import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ResilientHttpClient } from '../../common/resilience/resilient-client';
import { InterswitchClient, isSafePublicHttpsUrl } from './interswitch.client';

describe('InterswitchClient', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  function setup() {
    const http = {
      fetch: jest.fn(),
    };
    const client = new InterswitchClient(
      http as unknown as ResilientHttpClient,
    );
    return { client, http };
  }

  describe('isSafePublicHttpsUrl (TSEC-05 SSRF defense)', () => {
    it('allows valid public HTTPS endpoints', () => {
      expect(
        isSafePublicHttpsUrl(
          'https://qtc-core-service.k8.isw.la/api/v1/qtc/core',
        ),
      ).toBe(true);
      expect(
        isSafePublicHttpsUrl('https://corporate360.interswitchgroup.com'),
      ).toBe(true);
    });

    it('rejects HTTP, localhost, credentials, and private/metadata IPs', () => {
      expect(
        isSafePublicHttpsUrl('http://corporate360.interswitchgroup.com'),
      ).toBe(false);
      expect(isSafePublicHttpsUrl('https://localhost/api')).toBe(false);
      expect(
        isSafePublicHttpsUrl('https://169.254.169.254/latest/meta-data'),
      ).toBe(false);
      expect(isSafePublicHttpsUrl('https://10.0.0.1/internal')).toBe(false);
      expect(isSafePublicHttpsUrl('https://192.168.1.1/admin')).toBe(false);
      expect(isSafePublicHttpsUrl('https://user:pass@example.com')).toBe(false);
    });
  });

  describe('fail-closed mock mode & live biller guard (TSEC-07)', () => {
    it('runs in mock mode in non-production when credentials are blank', async () => {
      process.env.NODE_ENV = 'test';
      delete process.env.INTERSWITCH_REQUESTER_BEARER;
      delete process.env.INTERSWITCH_REQUESTER_TOKEN;
      const { client } = setup();

      expect(client.isMockMode()).toBe(true);
      const categories = await client.getBillerCategories();
      expect(categories).toHaveLength(1);
      expect(categories[0].name).toBe('Tax');
    });

    it('fails closed in production when credentials are missing and INTERSWITCH_MOCK_MODE is not true', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.INTERSWITCH_MOCK_MODE;
      delete process.env.INTERSWITCH_REQUESTER_BEARER;
      delete process.env.INTERSWITCH_REQUESTER_TOKEN;
      const { client } = setup();

      expect(client.isMockMode()).toBe(false);
      await expect(client.getBillerCategories()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('refuses to serve fabricated fixture billers when running in live mode', async () => {
      process.env.INTERSWITCH_REQUESTER_BEARER = 'live-bearer';
      process.env.INTERSWITCH_REQUESTER_TOKEN = 'live-token';
      const { client } = setup();

      expect(client.isMockMode()).toBe(false);
      await expect(client.getTaxBillers()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('allows explicit INTERSWITCH_MOCK_MODE=true in staging', () => {
      process.env.NODE_ENV = 'production';
      process.env.INTERSWITCH_MOCK_MODE = 'true';
      delete process.env.INTERSWITCH_REQUESTER_BEARER;
      delete process.env.INTERSWITCH_REQUESTER_TOKEN;
      const { client } = setup();

      expect(client.isMockMode()).toBe(true);
    });
  });

  describe('checkout URL routing & injection protection (TSEC-02, TSEC-05)', () => {
    it('rejects non-numeric billerId to prevent path traversal SSRF', async () => {
      const { client } = setup();
      await expect(
        client.getPaymentItems('../../third-party-client/generate-client-id'),
      ).rejects.toThrow(BadRequestException);
    });

    it('routes checkoutUrl to StackHR mock checkout stub in mock mode (never live IC360)', () => {
      process.env.NODE_ENV = 'test';
      process.env.STACKHR_APP_URL = 'https://staging.stackhr.app';
      delete process.env.INTERSWITCH_REQUESTER_BEARER;
      delete process.env.INTERSWITCH_REQUESTER_TOKEN;
      const { client } = setup();

      const url = client.buildTaxCheckoutUrl({
        billerCode: '34018BERS',
        paymentItemCode: '0534018802',
        amountNaira: 236506,
        customerId: '5676888999',
        uniqueClientId: 'MOCK_CLIENT_1',
      });

      expect(url).toBe(
        'https://staging.stackhr.app/compliance/tax-remittance/mock-checkout?billerCode=34018BERS&paymentItemCode=0534018802&amount=236506&customerId=5676888999&uniqueClientId=MOCK_CLIENT_1',
      );
    });

    it('routes checkoutUrl to corporate360.interswitchgroup.com in live mode', () => {
      process.env.INTERSWITCH_REQUESTER_BEARER = 'live-bearer';
      process.env.INTERSWITCH_REQUESTER_TOKEN = 'live-token';
      const { client } = setup();

      const url = client.buildTaxCheckoutUrl({
        billerCode: '34018BERS',
        paymentItemCode: '0534018802',
        amountNaira: 236506,
        customerId: '5676888999',
        uniqueClientId: 'FB4ABA6A90614E7498E4DF167D50704C',
      });

      expect(url).toBe(
        'https://corporate360.interswitchgroup.com/tax/pay?billerCode=34018BERS&paymentItemCode=0534018802&amount=236506&customerId=5676888999&uniqueClientId=FB4ABA6A90614E7498E4DF167D50704C',
      );
    });

    it('rejects parameter injection characters in billerCode or invalid amount', () => {
      const { client } = setup();
      expect(() =>
        client.buildTaxCheckoutUrl({
          billerCode: '34018BERS&amount=1',
          paymentItemCode: '0534018802',
          amountNaira: 236506,
          customerId: '5676888999',
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        client.buildTaxCheckoutUrl({
          billerCode: '34018BERS',
          paymentItemCode: '0534018802',
          amountNaira: 0,
          customerId: '5676888999',
        }),
      ).toThrow(BadRequestException);
    });
  });

  describe('caching (TSEC-09)', () => {
    it('caches payment items for repeated lookups', async () => {
      const { client } = setup();
      const first = await client.getPaymentItems('34001');
      const second = await client.getPaymentItems('34001');
      expect(first.length).toBeGreaterThan(0);
      expect(second).toBe(first);
    });
  });
});
