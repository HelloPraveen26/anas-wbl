import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsString, IsIn, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class CreatePaymentDto {
  @ApiProperty({
    description: 'Payment amount',
    example: 100.50,
    minimum: 0.01,
  })
  @IsNumber({}, { message: 'Amount must be a valid number' })
  @Min(0.01, { message: 'Amount must be greater than 0' })
  @Type(() => Number)
  amount: number;

  @ApiProperty({
    description: 'Optional reference for the payment',
    example: 'ORDER-123456',
    required: false,
  })
  @IsOptional()
  @IsString({ message: 'Reference must be a string' })
  reference?: string;

  @ApiPropertyOptional({
    description: 'Base payment amount before taxes',
    example: 100,
  })
  @IsOptional()
  @IsNumber({}, { message: 'Base amount must be a valid number' })
  @Type(() => Number)
  baseAmount?: number;

  @ApiPropertyOptional({
    description: 'Payment gateway to use: payu, razorpay, or instamojo (default: razorpay)',
    enum: ['payu', 'razorpay', 'instamojo'],
    example: 'razorpay',
    default: 'razorpay',
  })
  @IsOptional()
  @IsIn(['payu', 'razorpay', 'instamojo'], { message: 'gateway must be payu, razorpay, or instamojo' })
  gateway?: 'payu' | 'razorpay' | 'instamojo';
}
