import { isIP } from 'node:net';
import { registerDecorator, type ValidationOptions } from 'class-validator';

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA fc00::/7
  if (
    ip.startsWith('fe8') ||
    ip.startsWith('fe9') ||
    ip.startsWith('fea') ||
    ip.startsWith('feb')
  ) {
    return true; // link-local fe80::/10
  }
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (isIP(mapped) === 4) {
      return isPrivateOrReservedIpv4(mapped);
    }
    // Hex-encoded IPv4-mapped IPv6 (e.g. ::ffff:7f00:1) — reject conservatively
    return true;
  }
  return false;
}

export function isPublicHttpsUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!rawHost) return false;

  if (
    rawHost === 'localhost' ||
    rawHost.endsWith('.localhost') ||
    rawHost.endsWith('.local') ||
    rawHost.endsWith('.internal')
  ) {
    return false;
  }

  const ipVersion = isIP(rawHost);
  if (ipVersion === 4) {
    return !isPrivateOrReservedIpv4(rawHost);
  }
  if (ipVersion === 6) {
    return !isPrivateOrReservedIpv6(rawHost);
  }

  // Require a public hostname with at least one dot (TLD)
  return (
    rawHost.includes('.') && !rawHost.startsWith('.') && !rawHost.endsWith('.')
  );
}

export function isAllowedAppUrl(value: unknown): boolean {
  if (!isPublicHttpsUrl(value)) {
    return false;
  }

  const parsed = new URL(value as string);
  const host = parsed.hostname.toLowerCase();

  if (host === 'stackhr.app' || host.endsWith('.stackhr.app')) {
    return true;
  }

  const configuredAppUrl = process.env.STACKHR_APP_URL;
  if (configuredAppUrl) {
    try {
      const allowedHost = new URL(configuredAppUrl).hostname.toLowerCase();
      if (host === allowedHost) {
        return true;
      }
    } catch {
      // Ignore malformed env var
    }
  }

  return false;
}

/**
 * Validates that a string is an HTTPS URL pointing to a public host
 * (blocks http://, javascript:, data:, localhost, and private/metadata IPs).
 */
export function IsPublicHttpsUrl(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isPublicHttpsUrl',
      target: object.constructor,
      propertyName,
      options: {
        message: `${propertyName} must be a valid public HTTPS URL`,
        ...validationOptions,
      },
      validator: {
        validate(value: unknown) {
          return isPublicHttpsUrl(value);
        },
      },
    });
  };
}

/**
 * Validates that a string is an HTTPS URL belonging to the configured
 * STACKHR_APP_URL host or stackhr.app (prevents phishing link injection).
 */
export function IsAllowedAppUrl(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isAllowedAppUrl',
      target: object.constructor,
      propertyName,
      options: {
        message: `${propertyName} must be an HTTPS URL on an allowed StackHR domain`,
        ...validationOptions,
      },
      validator: {
        validate(value: unknown) {
          return isAllowedAppUrl(value);
        },
      },
    });
  };
}
