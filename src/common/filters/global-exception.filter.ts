import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { RequestContextService } from '../context/request-context.service';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const exceptionResponse =
      exception instanceof HttpException ? exception.getResponse() : null;

    let message = 'An unexpected error occurred';
    // Machine-readable extras an exception may carry (e.g. PLAN_UPGRADE_REQUIRED).
    let code: string | undefined;
    let details: unknown;
    let errorString = 'InternalServerError';

    let internalMessage = message;
    if (typeof exceptionResponse === 'string') {
      message = exceptionResponse;
      internalMessage = message;
      errorString =
        exception instanceof HttpException
          ? exception.name
          : 'InternalServerError';
    } else if (
      typeof exceptionResponse === 'object' &&
      exceptionResponse !== null
    ) {
      const resObj = exceptionResponse as Record<string, unknown>;
      const rawMessage = resObj.message;

      if (Array.isArray(rawMessage) && rawMessage.length > 0) {
        message = String(rawMessage[0]);
      } else if (typeof rawMessage === 'string') {
        message = rawMessage;
      } else if (typeof resObj.error === 'string') {
        message = resObj.error;
      }
      internalMessage = message;

      if (typeof resObj.code === 'string') code = resObj.code;
      if (resObj.details !== undefined) details = resObj.details;

      if (typeof resObj.error === 'string') {
        errorString = resObj.error;
      } else if (exception instanceof HttpException) {
        errorString = exception.name;
      }
    } else if (exception instanceof Error) {
      // Never expose raw internal/DB error messages to HTTP clients on 5xx responses
      internalMessage = exception.message || message;
      errorString = 'InternalServerError';
    }

    const correlationId = RequestContextService.getCorrelationId();
    const traceId = RequestContextService.getTraceId();

    if (status >= 500) {
      const stack = exception instanceof Error ? exception.stack : undefined;
      this.logger.error(
        `${internalMessage} [${exception instanceof Error ? exception.name : errorString}]`,
        stack,
        JSON.stringify({ correlationId, traceId, status }),
      );
      if (!(exception instanceof HttpException)) {
        message = 'An unexpected error occurred';
      }
    } else {
      this.logger.warn(
        `${internalMessage} [${errorString}] (Status: ${status})`,
        JSON.stringify({ correlationId, traceId }),
      );
    }

    response.status(status).json({
      success: false,
      message,
      data: null,
      error: {
        error: errorString,
        statusCode: status,
        ...(code ? { code } : {}),
        ...(details !== undefined ? { details } : {}),
        correlationId: correlationId || undefined,
        traceId: traceId || undefined,
      },
    });
  }
}
