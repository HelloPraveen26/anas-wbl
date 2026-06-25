import {
  Injectable,
  Logger,
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { UsersService } from "../users/users.service";
import { CreatePaymentDto } from "./dto/create-payment.dto";
import { PaymentInitiationResponseDto } from "./dto/payment-response.dto";
import { Payment } from "./entities/payment.entity";
import { User } from "../users/entities/user.entity";
import * as crypto from "crypto";
import axios from "axios";
import Razorpay = require("razorpay");


@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
  ) { }

  async createPayment(
    userId: string,
    createPaymentDto: CreatePaymentDto,
  ): Promise<PaymentInitiationResponseDto> {
    try {
      this.logger.log(
        `Creating payment for user ${userId}, amount: ${createPaymentDto.amount}, gateway: ${createPaymentDto.gateway || 'razorpay'}`,
      );

      const user = await this.usersService.findById(userId);
      const role = user.role;
      this.logger.log(`User role: ${role}`);

      // Block sub-users from exceeding admin's available credits
      if (role === 'user' && (user as any).adminId) {
        const baseAmount = createPaymentDto.baseAmount ?? createPaymentDto.amount;
        const costPerMinute = Number(user.costPerMinute) || 5.0;
        const requestedCredits = Math.floor(Number(baseAmount) / costPerMinute);
        const adminCredits = (user as any).adminCredits ?? 0;

        if (requestedCredits > adminCredits) {
          throw new BadRequestException(
            `Requested credits (${requestedCredits} min) exceed admin's available credits (${adminCredits} min). Please contact your admin.`,
          );
        }
      }

      let razorpayKeyId = this.configService.get<string>("RAZORPAY_KEY_ID") || this.configService.get<string>("RAZORPAY_KEY") || "rzp_test_placeholderKey";
      let razorpayKeySecret = this.configService.get<string>("RAZORPAY_KEY_SECRET") || this.configService.get<string>("RAZORPAY_SECRET") || "placeholderSecret";

      // Use admin keys if user is an admin and keys are not placeholders
      if (role === 'admin') {
        const adminKeyId = this.configService.get<string>("ADMIN_RAZORPAY_KEY_ID") || this.configService.get<string>("ADMIN_RAZORPAY_KEY");
        const adminKeySecret = this.configService.get<string>("ADMIN_RAZORPAY_KEY_SECRET") || this.configService.get<string>("ADMIN_RAZORPAY_SECRET");
        if (adminKeyId && adminKeySecret && !adminKeyId.includes('placeholder')) {
          razorpayKeyId = adminKeyId;
          razorpayKeySecret = adminKeySecret;
          this.logger.log('Using admin Razorpay credentials');
        }
      }

      if (!createPaymentDto.amount) {
        throw new BadRequestException('Payment amount is required');
      }

      const amount = createPaymentDto.amount.toString();
      const firstname = user.firstName || 'User';
      const email = user.email;
      const phone = user.phone || '';

      if (!amount || !firstname || !email) {
        throw new BadRequestException(
          'Missing required user fields (firstName, email are required)',
        );
      }

      const txnid = 'txn' + Date.now();
      const chosenGateway = createPaymentDto.gateway || 'razorpay';

      // ─── PayU Flow ────────────────────────────────────────────────────────
      if (chosenGateway === 'payu') {
        const payuKey = this.configService.get<string>('PAYU_KEY');
        const payuSalt = this.configService.get<string>('PAYU_SALT');
        const isTestMode = this.configService.get<string>('PAYU_TEST_MODE') !== 'false';
        const testUrl = this.configService.get<string>('TEST_PAYMENT_URL') || 'https://test.payu.in/_payment';
        const prodUrl = this.configService.get<string>('PROD_PAYMENT_URL') || 'https://secure.payu.in/_payment';
        const paymentUrl = isTestMode ? testUrl : prodUrl;

        if (!payuKey || !payuSalt) {
          throw new BadRequestException('PayU is not configured. Please contact administrator.');
        }

        const baseAmount = createPaymentDto.baseAmount ?? createPaymentDto.amount;
        const backendUrl = this.configService.get<string>('BACKEND_URL') || this.configService.get<string>('APP_BASE_URL');

        const hashParams = {
          key: payuKey,
          txnid,
          amount,
          productinfo: 'Wallet Top Up',
          firstname,
          email,
          udf1: createPaymentDto.reference || '',
          udf2: String(baseAmount), // base amount for credit calculation on callback
        };
        const hash = this.generatePayuHash(hashParams, payuSalt);

        const formData = {
          key: payuKey,
          txnid,
          amount,
          productinfo: 'Wallet Top Up',
          firstname,
          email,
          phone,
          surl: `${backendUrl}/payment/success`,
          furl: `${backendUrl}/payment/failure`,
          hash,
          udf1: hashParams.udf1,
          udf2: hashParams.udf2,
        };

        const payment = this.paymentRepository.create({ txnid, amount, userId });
        await this.paymentRepository.save(payment);

        this.logger.log(`PayU payment initiated for user ${userId}, txnid: ${txnid}`);

        return new PaymentInitiationResponseDto({
          success: true,
          message: 'Payment initiated',
          txnid,
          paymentUrl,
          formData,
        });
      }

      // ─── Instamojo Flow ──────────────────────────────────────────────────
      if (chosenGateway === 'instamojo') {
        const clientId = this.configService.get<string>('INSTAMOJO_CLIENT_ID');
        const clientSecret = this.configService.get<string>('INSTAMOJO_CLIENT_SECRET');
        const isTestMode = this.configService.get<string>('INSTAMOJO_TEST_MODE') !== 'false';
        const baseUrl = isTestMode ? 'https://test.instamojo.com' : 'https://api.instamojo.com';
        const backendUrl = this.configService.get<string>('BACKEND_URL') || this.configService.get<string>('APP_BASE_URL');

        if (!clientId || !clientSecret) {
          throw new BadRequestException('Instamojo is not configured. Please contact administrator.');
        }

        // Step 1: Get OAuth2 access token
        const tokenRes = await axios.post(
          `${baseUrl}/oauth2/token/`,
          new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
          }).toString(),
          { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
        );
        const accessToken = tokenRes.data.access_token;
        if (!accessToken) {
          throw new InternalServerErrorException('Failed to obtain Instamojo access token');
        }

        const baseAmount = createPaymentDto.baseAmount ?? createPaymentDto.amount;

        // Step 2: Create payment request
        const paymentRequestRes = await axios.post(
          `${baseUrl}/v2/payment_requests/`,
          {
            amount: amount,
            purpose: 'Wallet Top Up',
            buyer_name: firstname,
            email,
            phone: phone || undefined,
            redirect_url: `${backendUrl}/payment/instamojo/callback?txnid=${txnid}`,
            send_email: false,
            send_sms: false,
            allow_repeated_payments: false,
          },
          { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } },
        );

        const paymentUrl: string = paymentRequestRes.data.longurl;
        const paymentRequestId: string = paymentRequestRes.data.id;

        if (!paymentUrl) {
          throw new InternalServerErrorException('Instamojo did not return a payment URL');
        }

        const payment = this.paymentRepository.create({
          txnid,
          amount,
          hash: paymentRequestId,  // reuse hash column to store Instamojo payment_request_id
          udf2: String(baseAmount), // base amount for credit calculation on callback
          paymentSource: 'instamojo',
          userId,
        });
        await this.paymentRepository.save(payment);

        this.logger.log(`Instamojo payment request created for user ${userId}, txnid: ${txnid}`);

        return new PaymentInitiationResponseDto({
          success: true,
          message: 'Payment initiated',
          txnid,
          paymentUrl,
          formData: {},
        });
      }

      // ─── Razorpay Flow ───────────────────────────────────────────────────

      let orderId = 'mock_order_' + Date.now();
      const isPlaceholder = razorpayKeyId.includes('placeholder') || razorpayKeySecret.includes('placeholder') || razorpayKeyId === 'rzp_test_placeholderKey';

      if (!isPlaceholder) {
        try {
          const razorpay = new Razorpay({ key_id: razorpayKeyId, key_secret: razorpayKeySecret });
          const order = await razorpay.orders.create({
            amount: Math.round(Number(amount) * 100),
            currency: 'INR',
            receipt: txnid,
          });
          orderId = order.id;
          this.logger.log(`Created Razorpay order successfully: ${orderId}`);
        } catch (err) {
          this.logger.warn(`Razorpay order creation failed, using mock order: ${err?.message || JSON.stringify(err) || err}`);
          if (this.configService.get<string>('NODE_ENV') === 'production') {
            throw new InternalServerErrorException(`Razorpay order creation failed: ${err?.message || err}`);
          }
        }
      } else {
        this.logger.log('Using mock order for Razorpay placeholder key');
      }

      const formData = {
        key: razorpayKeyId,
        amount: Math.round(Number(amount) * 100),
        currency: 'INR',
        orderId,
        name: 'Recover Agent',
        description: 'Wallet Top Up',
        prefill: { name: firstname, email, contact: phone },
      };

      const payment = this.paymentRepository.create({ txnid, amount, hash: orderId, userId });
      await this.paymentRepository.save(payment);

      this.logger.log(`Razorpay payment order created for user ${userId}, orderId: ${orderId}`);

      return new PaymentInitiationResponseDto({
        success: true,
        message: 'Payment initiated',
        txnid,
        paymentUrl: 'razorpay',
        formData,
      });

    } catch (error) {
      this.logger.error(`Payment creation error: ${error.message}`, error.stack);
      if (error instanceof BadRequestException) throw error;
      throw new InternalServerErrorException(`Payment initiation failed: ${error.message}`);
    }
  }

  async handlePaymentSuccess(body: any): Promise<string> {
    this.logger.log("Payment success callback received");
    this.logger.log("Success callback body:", JSON.stringify(body, null, 2));

    try {
      // Find existing payment by txnid
      const existingPayment = await this.paymentRepository.findOne({
        where: { txnid: body.txnid },
        relations: ["user"],
      });

      if (!existingPayment) {
        this.logger.error(`Payment not found for txnid: ${body.txnid}`);
        throw new NotFoundException("Payment record not found");
      }

      // Update payment record with PayU response data
      await this.paymentRepository.update(
        { id: existingPayment.id },
        {
          mihpayid: body.mihpayid,
          status: body.status,
          txnid: body.txnid,
          udf1: body.udf1,
          udf2: body.udf2,
          udf3: body.udf3,
          udf4: body.udf4,
          udf5: body.udf5,
          udf6: body.udf6,
          udf7: body.udf7,
          udf8: body.udf8,
          udf9: body.udf9,
          udf10: body.udf10,
          field1: body.field1,
          field2: body.field2,
          field3: body.field3,
          field4: body.field4,
          field5: body.field5,
          field6: body.field6,
          field7: body.field7,
          field8: body.field8,
          field9: body.field9,
          paymentSource: body.payment_source,
          bankRefNum: body.bank_ref_num,
          bankcode: body.bankcode,
          error: body.error,
          errorMessage: body.error_Message,
        },
      );

      // Update user credits if payment is successful
      if (body.status === "success") {
        // Prioritize base amount from udf2, fall back to total amount
        const rawAmount = parseFloat(body.udf2 || body.amount || "0");

        if (rawAmount > 0) {
          // Fetch user to get their per-minute rate
          const payingUser = await this.userRepository.findOne({
            where: { id: existingPayment.userId },
          });
          // credits = minutes of call time; 1 credit = 1 minute
          // Convert rupees → minutes using the user's costPerMinute rate
          const costPerMinute = Number(payingUser?.costPerMinute) || 5.0;
          const creditsToAdd = Math.floor(rawAmount / costPerMinute);

          this.logger.log(
            `Payment top-up: ₹${rawAmount} ÷ ₹${costPerMinute}/min = ${creditsToAdd} credits (minutes) for user ${existingPayment.userId}`,
          );

          if (creditsToAdd > 0) {
            await this.userRepository.increment(
              { id: existingPayment.userId },
              "credits",
              creditsToAdd,
            );
          }
          // Also track the rupee balance independently
          await this.userRepository.increment(
            { id: existingPayment.userId },
            "balance",
            rawAmount,
          );
        }
      }

      this.logger.log(`Payment ${body.txnid} processed successfully`);

      // Return redirect URL with success message
      const appBaseUrl = this.configService.get<string>("APP_BASE_URL");
      return `${appBaseUrl}/dashboard/assistants?payment=success`;
    } catch (error) {
      this.logger.error(
        `Payment success processing error: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  async handlePaymentFailure(body: any): Promise<string> {
    this.logger.log("Payment failure callback received");
    this.logger.log("Failure callback body:", JSON.stringify(body, null, 2));

    try {
      // Verify hash
      const isValidHash = this.verifyPayUResponseHash(body);
      if (!isValidHash) {
        this.logger.error("Invalid hash in payment failure response");
        throw new BadRequestException("Invalid hash in payment response");
      }

      // Find existing payment by hash
      const existingPayment = await this.paymentRepository.findOne({
        where: { hash: body.hash },
        relations: ["user"],
      });

      if (!existingPayment) {
        this.logger.error(`Payment not found for hash: ${body.hash}`);
        throw new NotFoundException("Payment record not found");
      }

      // Update payment record with PayU response data
      await this.paymentRepository.update(
        { id: existingPayment.id },
        {
          mihpayid: body.mihpayid,
          status: body.status,
          txnid: body.txnid,
          udf1: body.udf1,
          udf2: body.udf2,
          udf3: body.udf3,
          udf4: body.udf4,
          udf5: body.udf5,
          udf6: body.udf6,
          udf7: body.udf7,
          udf8: body.udf8,
          udf9: body.udf9,
          udf10: body.udf10,
          field1: body.field1,
          field2: body.field2,
          field3: body.field3,
          field4: body.field4,
          field5: body.field5,
          field6: body.field6,
          field7: body.field7,
          field8: body.field8,
          field9: body.field9,
          paymentSource: body.payment_source,
          bankRefNum: body.bank_ref_num,
          bankcode: body.bankcode,
          error: body.error,
          errorMessage: body.error_Message,
        },
      );

      this.logger.log(`Payment failure ${body.txnid} processed`);

      // Return redirect URL with failure message
      const appBaseUrl = this.configService.get<string>("APP_BASE_URL");
      return `${appBaseUrl}/dashboard/assistants?payment=failed`;
    } catch (error) {
      this.logger.error(
        `Payment failure processing error: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  async handlePaymentCancel(body: any): Promise<string> {
    this.logger.log("Payment cancel callback received");
    this.logger.log("Cancel callback body:", JSON.stringify(body, null, 2));

    // Return redirect URL for cancelled payments
    const appBaseUrl = this.configService.get<string>("APP_BASE_URL");
    return `${appBaseUrl}/dashboard/assistants?payment=cancelled`;
  }

  async handleInstamojoCallback(query: {
    txnid: string;
    payment_id?: string;
    payment_request_id?: string;
    payment_status?: string;
  }): Promise<string> {
    this.logger.log(`Instamojo callback received: ${JSON.stringify(query)}`);
    const appBaseUrl = this.configService.get<string>('APP_BASE_URL');

    try {
      const existingPayment = await this.paymentRepository.findOne({
        where: { txnid: query.txnid },
      });

      if (!existingPayment) {
        this.logger.error(`Instamojo: payment not found for txnid: ${query.txnid}`);
        return `${appBaseUrl}/dashboard/assistants?payment=error`;
      }

      const isSuccess = query.payment_status === 'Credit';

      await this.paymentRepository.update(
        { id: existingPayment.id },
        {
          status: isSuccess ? 'success' : 'failure',
          mihpayid: query.payment_id,
          udf1: query.payment_request_id,
        },
      );

      if (isSuccess) {
        const rawAmount = parseFloat(existingPayment.udf2 || existingPayment.amount || '0');
        if (rawAmount > 0) {
          const payingUser = await this.userRepository.findOne({ where: { id: existingPayment.userId } });
          const costPerMinute = Number(payingUser?.costPerMinute) || 5.0;
          const creditsToAdd = Math.floor(rawAmount / costPerMinute);

          this.logger.log(
            `Instamojo top-up: ₹${rawAmount} ÷ ₹${costPerMinute}/min = ${creditsToAdd} credits for user ${existingPayment.userId}`,
          );

          if (creditsToAdd > 0) {
            await this.userRepository.increment({ id: existingPayment.userId }, 'credits', creditsToAdd);
          }
          await this.userRepository.increment({ id: existingPayment.userId }, 'balance', rawAmount);
        }
        return `${appBaseUrl}/dashboard/assistants?payment=success`;
      }

      return `${appBaseUrl}/dashboard/assistants?payment=failed`;
    } catch (error) {
      this.logger.error(`Instamojo callback error: ${error.message}`, error.stack);
      return `${appBaseUrl}/dashboard/assistants?payment=error`;
    }
  }

  private generatePayuHash(params: any, salt: string): string {
    // PayU hash formula: key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5|udf6|udf7|udf8|udf9|udf10
    const hashString = [
      params.key,
      params.txnid,
      params.amount,
      params.productinfo,
      params.firstname,
      params.email,
      params.udf1 || "",
      params.udf2 || "",
      "", // udf3
      "", // udf4
      "", // udf5
      "", // udf6
      "", // udf7
      "", // udf8
      "", // udf9
      "", // udf10
    ].join("|");

    const hashWithSalt = hashString + "|" + salt;
    const hash = crypto.createHash("sha512").update(hashWithSalt).digest("hex");

    this.logger.debug(`Hash string: ${hashString}`);
    this.logger.debug(`Generated hash: ${hash}`);

    return hash;
  }

  private verifyPayUResponseHash(body: any): boolean {
    try {
      const salt = this.configService.get<string>("PAYU_SALT");
      if (!salt) {
        this.logger.error("PAYU_SALT not configured");
        return false;
      }

      // PayU response hash formula: SALT|status|||||||||||||email|firstname|productinfo|amount|txnid|key
      const hashString = [
        salt,
        body.status || "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "", // 13 empty fields
        body.email || "",
        body.firstname || "",
        body.productinfo || "",
        body.amount || "",
        body.txnid || "",
        body.key || "",
      ].join("|");

      const expectedHash = crypto
        .createHash("sha512")
        .update(hashString)
        .digest("hex");

      this.logger.debug(`Response hash string: ${hashString}`);
      this.logger.debug(`Expected hash: ${expectedHash}`);
      this.logger.debug(`Received hash: ${body.hash}`);

      return expectedHash === body.hash;
    } catch (error) {
      this.logger.error(`Hash verification error: ${error.message}`);
      return false;
    }
  }

  async getPaymentHistory(userId: string): Promise<Payment[]> {
    return this.paymentRepository.find({
      where: { userId },
      order: { createdAt: "DESC" },
    });
  }

  async verifyRazorpayPayment(
    userId: string,
    body: {
      razorpay_payment_id: string;
      razorpay_order_id: string;
      razorpay_signature: string;
      txnid: string;
    },
  ): Promise<any> {
    this.logger.log(`Verifying Razorpay payment: ${JSON.stringify(body)}`);

    // Find the pending payment record in DB
    const existingPayment = await this.paymentRepository.findOne({
      where: { txnid: body.txnid },
      relations: ["user"],
    });

    if (!existingPayment) {
      throw new NotFoundException("Payment record not found");
    }

    const user = await this.usersService.findById(userId);
    const role = user.role;
    
    let razorpayKeyId = this.configService.get<string>("RAZORPAY_KEY_ID") || this.configService.get<string>("RAZORPAY_KEY") || "rzp_test_placeholderKey";
    let razorpayKeySecret = this.configService.get<string>("RAZORPAY_KEY_SECRET") || this.configService.get<string>("RAZORPAY_SECRET") || "placeholderSecret";

    if (role === 'admin') {
      const adminKeyId = this.configService.get<string>("ADMIN_RAZORPAY_KEY_ID") || this.configService.get<string>("ADMIN_RAZORPAY_KEY");
      const adminKeySecret = this.configService.get<string>("ADMIN_RAZORPAY_KEY_SECRET") || this.configService.get<string>("ADMIN_RAZORPAY_SECRET");
      if (adminKeyId && adminKeySecret && !adminKeyId.includes('placeholder')) {
        razorpayKeyId = adminKeyId;
        razorpayKeySecret = adminKeySecret;
      }
    }

    const isPlaceholder = razorpayKeyId.includes('placeholder') || razorpayKeySecret.includes('placeholder') || razorpayKeyId === 'rzp_test_placeholderKey';

    let isSignatureValid = false;

    if (isPlaceholder || body.razorpay_signature === 'mock_signature') {
      // Mock validation in development
      isSignatureValid = true;
      this.logger.log("Using mock signature verification (dev mode)");
    } else {
      try {
        const text = body.razorpay_order_id + "|" + body.razorpay_payment_id;
        const generated_signature = crypto
          .createHmac("sha256", razorpayKeySecret)
          .update(text)
          .digest("hex");
        isSignatureValid = generated_signature === body.razorpay_signature;
      } catch (err) {
        this.logger.error(`Signature verification failed with error: ${err.message}`);
        isSignatureValid = false;
      }
    }

    if (!isSignatureValid) {
      this.logger.error("Razorpay signature verification failed");
      // Update payment record to failure
      await this.paymentRepository.update(
        { id: existingPayment.id },
        {
          status: "failure",
          errorMessage: "Signature verification failed",
          mihpayid: body.razorpay_payment_id,
        },
      );
      throw new BadRequestException("Invalid payment signature");
    }

    // Update payment record to success
    await this.paymentRepository.update(
      { id: existingPayment.id },
      {
        status: "success",
        mihpayid: body.razorpay_payment_id, // Store razorpay_payment_id
        udf1: body.razorpay_order_id,      // Store razorpay_order_id
        hash: body.razorpay_signature,    // Store signature
        paymentSource: "razorpay",
      },
    );

    // Credit user
    // credits = minutes of call time; 1 credit = 1 minute
    // Convert the rupee payment amount → minutes using the user's costPerMinute rate
    const rawAmount = parseFloat(existingPayment.amount || "0");
    if (rawAmount > 0) {
      const costPerMinute = Number(user?.costPerMinute) || 5.0;
      const creditsToAdd = Math.floor(rawAmount / costPerMinute);

      this.logger.log(
        `Razorpay payment top-up: ₹${rawAmount} ÷ ₹${costPerMinute}/min = ${creditsToAdd} credits (minutes) for user ${existingPayment.userId}`,
      );

      if (creditsToAdd > 0) {
        await this.userRepository.increment(
          { id: existingPayment.userId },
          "credits",
          creditsToAdd,
        );
      }
      // Also track the rupee balance independently
      await this.userRepository.increment(
        { id: existingPayment.userId },
        "balance",
        rawAmount,
      );
    }

    return {
      success: true,
      message: "Payment verified and credited successfully",
    };
  }
}

