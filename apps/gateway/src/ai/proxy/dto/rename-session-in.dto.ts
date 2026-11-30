import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class RenameSessionInDto {
  @ApiProperty({ description: '수정할 세션 제목', example: '새로운 세션 제목', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  title: string;
}
