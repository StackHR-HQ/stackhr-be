import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AttachReceiptDto } from '../../spend/dto/attach-receipt.dto';
import { SendWaitlistLaunchEmailDto } from '../../waitlist/dto/send-waitlist-launch-email.dto';

describe('Safe URL DTO validation', () => {
  describe('AttachReceiptDto (@IsPublicHttpsUrl)', () => {
    it.each([
      'https://cdn.stackhr.app/receipts/abc.pdf',
      'https://storage.googleapis.com/bucket/receipt.png',
    ])('allows valid public HTTPS URL: %s', async (receiptUrl) => {
      const dto = plainToInstance(AttachReceiptDto, { receiptUrl });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it.each([
      'http://cdn.stackhr.app/receipts/abc.pdf',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://localhost/admin',
      'https://127.0.0.1/secret',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal',
      'https://172.16.0.1/internal',
      'https://192.168.1.1/router',
      'https://[::1]/loopback',
      'https://user:pass@cdn.stackhr.app/receipt.pdf',
      'https://intranet.internal/file',
    ])('rejects unsafe or private URL: %s', async (receiptUrl) => {
      const dto = plainToInstance(AttachReceiptDto, { receiptUrl });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe('SendWaitlistLaunchEmailDto (@IsAllowedAppUrl)', () => {
    const originalAppUrl = process.env.STACKHR_APP_URL;

    afterEach(() => {
      if (originalAppUrl === undefined) {
        delete process.env.STACKHR_APP_URL;
      } else {
        process.env.STACKHR_APP_URL = originalAppUrl;
      }
    });

    it('allows stackhr.app and subdomains over HTTPS', async () => {
      const dto = plainToInstance(SendWaitlistLaunchEmailDto, {
        signupUrl: 'https://app.stackhr.app/signup',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it('allows the configured STACKHR_APP_URL host over HTTPS', async () => {
      process.env.STACKHR_APP_URL = 'https://staging-frontend.example.com';
      const dto = plainToInstance(SendWaitlistLaunchEmailDto, {
        signupUrl: 'https://staging-frontend.example.com/register',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it.each([
      'https://evil-phishing.com/signup',
      'http://app.stackhr.app/signup',
      'https://stackhr.app.evil.com/signup',
      'https://localhost:3000/signup',
    ])('rejects untrusted or non-HTTPS signupUrl: %s', async (signupUrl) => {
      const dto = plainToInstance(SendWaitlistLaunchEmailDto, { signupUrl });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });
});

