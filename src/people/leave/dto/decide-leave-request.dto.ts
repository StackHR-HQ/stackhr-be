import { IsIn, IsNotEmpty, IsString } from 'class-validator';

export class DecideLeaveRequestDto {
  @IsString()
  @IsNotEmpty()
  @IsIn(['approved', 'rejected', 'APPROVED', 'REJECTED'], {
    message: 'status must be approved or rejected',
  })
  status: string;
}

