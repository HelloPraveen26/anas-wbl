import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsOptional, IsInt, Min, Max, IsString } from 'class-validator';

export class ChatLogsQueryDto {
  @ApiPropertyOptional({
    description: 'Page number (1-based)',
    example: 1,
    minimum: 1,
    default: 1
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Transform(({ value }) => parseInt(value) || 1)
  page?: number = 1;

  @ApiPropertyOptional({
    description: 'Number of records per page',
    example: 10,
    minimum: 1,
    maximum: 10,
    default: 10
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  @Transform(({ value }) => Math.min(parseInt(value) || 10, 10))
  limit?: number = 10;

  @ApiPropertyOptional({
    description: 'Filter by room name (fuzzy)',
    example: 'sip-d27042ad'
  })
  @IsOptional()
  @IsString()
  roomName?: string;

  @ApiPropertyOptional({
    description: 'Filter by assistant name (fuzzy)',
    example: 'Default Assistant'
  })
  @IsOptional()
  @IsString()
  assistantName?: string;

  @ApiPropertyOptional({
    description: 'Filter by assistant phone number (exact or fuzzy)',
    example: '+917943446719'
  })
  @IsOptional()
  @IsString()
  assistantPhone?: string;

  @ApiPropertyOptional({
    description: 'Filter by customer phone number (exact or fuzzy)',
    example: '+919361363667'
  })
  @IsOptional()
  @IsString()
  customerPhone?: string;

  @ApiPropertyOptional({
    description: 'Filter by start date and time (ISO format)',
    example: '2026-06-16T12:00:00.000Z'
  })
  @IsOptional()
  @IsString()
  fromDate?: string;

  @ApiPropertyOptional({
    description: 'Filter by end date and time (ISO format)',
    example: '2026-06-17T12:00:00.000Z'
  })
  @IsOptional()
  @IsString()
  toDate?: string;
}
