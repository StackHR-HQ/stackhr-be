import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import type { AuthenticatedRequest } from './auth.types';
import { AcceptInvitationDto } from './dto/accept-invitation.dto';
import { SignupBusinessDto } from './dto/signup-business.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { LoginDto } from './dto/login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { RevokeSessionsQueryDto } from './dto/revoke-sessions-query.dto';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /** Public: the accept page checks the link before asking for a password. */
  @Get('invitations/:token')
  previewInvitation(@Param('token') token: string) {
    return this.authService.previewInvitation(token);
  }

  /** Public: sets a password (or confirms an existing one) and signs the employee in. */
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post('invitations/accept')
  async acceptInvitation(
    @Body(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    )
    body: AcceptInvitationDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.acceptEmployeeInvitation(
      body,
      this.sessionOptions(request),
    );
    this.authService.setSessionCookie(response, result.token);
    return {
      user: this.authService.toFrontendUser(result.user),
      token: result.token,
    };
  }

  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post(['business/register', 'business/signup'])
  async signupBusiness(@Body() dto: SignupBusinessDto) {
    return this.authService.signupBusiness({
      email: dto.email,
      password: dto.password,
      confirmPassword: dto.confirmPassword,
      companyName: dto.companyName || dto.organizationName || '',
      organizationSlug: dto.organizationSlug,
    });
  }

  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post('business/verify-email')
  async verifyBusinessEmail(
    @Body() dto: VerifyEmailDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.verifyBusinessEmail(
      dto.email,
      dto.code,
      this.sessionOptions(request),
    );
    this.authService.setSessionCookie(response, result.token);
    return {
      user: this.authService.toFrontendUser(result.user),
      token: result.token,
      onboarding: result.onboarding,
    };
  }

  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post('business/resend-verification')
  resendBusinessVerification(@Body() dto: ResendVerificationDto) {
    return this.authService.resendBusinessVerification(dto.email);
  }

  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post('business/login')
  async loginBusiness(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.loginBusiness(
      {
        email: dto.email,
        password: dto.password,
        orgSlug: dto.orgSlug,
        rememberMe: dto.rememberMe,
      },
      this.sessionOptions(request),
    );

    this.authService.setSessionCookie(
      response,
      result.token,
      dto.rememberMe ?? true,
    );
    return {
      user: this.authService.toFrontendUser(result.user),
      token: result.token,
    };
  }

  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post('admin/login')
  async loginAdmin(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.loginStackhrAdmin(
      {
        email: dto.email,
        password: dto.password,
        rememberMe: dto.rememberMe,
      },
      this.sessionOptions(request),
    );

    this.authService.setSessionCookie(
      response,
      result.token,
      dto.rememberMe ?? true,
    );
    return {
      user: this.authService.toFrontendUser(result.user),
      token: result.token,
    };
  }

  @UseGuards(AuthGuard)
  @Post('logout')
  async logout(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const token = this.authService.getTokenFromRequest(request);
    if (token) {
      await this.authService.logout(token);
    }
    this.authService.clearSessionCookie(response);
    return { success: true };
  }

  @UseGuards(AuthGuard)
  @Get('me')
  getCurrentUser(@Req() request: AuthenticatedRequest) {
    return { user: this.authService.toFrontendUser(request.user!) };
  }

  @UseGuards(AuthGuard)
  @Get('sessions')
  listSessions(@Req() request: AuthenticatedRequest) {
    const currentToken = this.authService.getTokenFromRequest(request);
    return this.authService.listUserSessions(request.user!.id, currentToken);
  }

  @UseGuards(AuthGuard)
  @Delete('sessions/:id')
  revokeSession(
    @Req() request: AuthenticatedRequest,
    @Param('id') sessionId: string,
  ) {
    return this.authService.revokeUserSession(
      request.user!.id,
      sessionId,
      request.user!.organizationId,
    );
  }

  @UseGuards(AuthGuard)
  @Delete('sessions')
  async revokeAllSessions(
    @Req() request: AuthenticatedRequest,
    @Query() query: RevokeSessionsQueryDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const currentToken = this.authService.getTokenFromRequest(request);
    const result = await this.authService.revokeAllUserSessions(
      request.user!.id,
      {
        excludeCurrent: query.excludeCurrent,
        currentToken,
        organizationId: request.user!.organizationId,
      },
    );
    if (!query.excludeCurrent) {
      this.authService.clearSessionCookie(response);
    }
    return result;
  }

  @Throttle({ default: { ttl: 60000, limit: 3 } })
  @Post('forgot-password')
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Get('reset-password/verify')
  verifyResetToken(@Query('token') token: string) {
    return this.authService.verifyResetToken(token);
  }

  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post('reset-password')
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.resetPassword(
      dto,
      this.sessionOptions(request),
    );
    this.authService.setSessionCookie(response, result.token);
    return {
      user: this.authService.toFrontendUser(result.user),
      token: result.token,
      message: result.message,
    };
  }

  @UseGuards(AuthGuard)
  @Post('change-password')
  async changePassword(
    @Req() request: AuthenticatedRequest,
    @Body() dto: ChangePasswordDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.changePassword(
      request.user!,
      dto,
      this.sessionOptions(request),
    );
    this.authService.setSessionCookie(response, result.token);
    return {
      user: this.authService.toFrontendUser(result.user),
      token: result.token,
      message: result.message,
    };
  }

  private sessionOptions(request: Request) {
    return {
      ipAddress: request.ip,
      userAgent: request.get('user-agent') ?? undefined,
    };
  }
}
