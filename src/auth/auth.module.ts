import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { RolesGuard } from './roles.guard';
import { SessionCleanupSchedulerService } from './session-cleanup-scheduler.service';
import { NotificationsModule } from '../notifications/notifications.module';

@Global()
@Module({
  imports: [NotificationsModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthGuard,
    RolesGuard,
    SessionCleanupSchedulerService,
  ],
  exports: [AuthService, AuthGuard, RolesGuard],
})
export class AuthModule {}
