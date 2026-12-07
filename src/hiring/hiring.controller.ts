import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { USER_ROLES } from '../auth/auth.constants';
import { CurrentUser, RequireRoles } from '../auth/auth.decorators';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthenticatedUser } from '../auth/auth.types';
import { RolesGuard } from '../auth/roles.guard';
import {
  EnableHiringDto,
  GrantHiringAccessDto,
  ListHiringActivityQueryDto,
  MintLoginLinkDto,
} from './dto/hiring.dto';
import { HiringService } from './hiring.service';

const HIRING_ADMIN_ROLES = [
  USER_ROLES.BUSINESS_OWNER,
  USER_ROLES.BUSINESS_ADMIN,
  USER_ROLES.HR_ADMIN,
];

const HIRING_ACCESS_ROLES = [
  USER_ROLES.BUSINESS_OWNER,
  USER_ROLES.BUSINESS_ADMIN,
  USER_ROLES.HR_ADMIN,
  USER_ROLES.MANAGER,
];

@Controller('hiring')
@UseGuards(AuthGuard, RolesGuard)
export class HiringController {
  constructor(private readonly hiringService: HiringService) {}

  @Get('status')
  getStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.hiringService.getStatus(user);
  }

  @Get('activity')
  @RequireRoles(...HIRING_ACCESS_ROLES)
  getActivity(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListHiringActivityQueryDto,
  ) {
    return this.hiringService.getActivity(user, query.limit ?? 50);
  }

  @Post('enable')
  @RequireRoles(...HIRING_ADMIN_ROLES)
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  enableHiring(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: EnableHiringDto,
  ) {
    return this.hiringService.enableHiring(user, dto);
  }

  @Post('login-link')
  @HttpCode(HttpStatus.OK)
  @RequireRoles(...HIRING_ACCESS_ROLES)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  mintLoginLink(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: MintLoginLinkDto,
  ) {
    return this.hiringService.mintLoginLink(user, dto);
  }

  @Get('users')
  @RequireRoles(...HIRING_ADMIN_ROLES)
  listUsers(@CurrentUser() user: AuthenticatedUser) {
    return this.hiringService.listUsers(user);
  }

  @Post('users/:userId/access')
  @RequireRoles(...HIRING_ADMIN_ROLES)
  @Throttle({ default: { ttl: 60000, limit: 15 } })
  grantUserAccess(
    @CurrentUser() user: AuthenticatedUser,
    @Param('userId') targetUserId: string,
    @Body() dto: GrantHiringAccessDto,
  ) {
    return this.hiringService.grantUserAccess(user, targetUserId, dto);
  }

  @Delete('users/:userId/access')
  @RequireRoles(...HIRING_ADMIN_ROLES)
  @Throttle({ default: { ttl: 60000, limit: 15 } })
  revokeUserAccess(
    @CurrentUser() user: AuthenticatedUser,
    @Param('userId') targetUserId: string,
  ) {
    return this.hiringService.revokeUserAccess(user, targetUserId);
  }

  @Post('org-sync')
  @HttpCode(HttpStatus.OK)
  @RequireRoles(...HIRING_ADMIN_ROLES)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  syncOrgStructure(@CurrentUser() user: AuthenticatedUser) {
    return this.hiringService.syncOrgStructureForUser(user);
  }

  @Delete('disconnect')
  @RequireRoles(USER_ROLES.BUSINESS_OWNER, USER_ROLES.BUSINESS_ADMIN)
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  disconnectHiring(@CurrentUser() user: AuthenticatedUser) {
    return this.hiringService.disconnectHiring(user);
  }
}
