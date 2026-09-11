import { describe, expect, it } from 'vitest';
import { classifyIp, embeddedIpv4, ipv4ToInt, ipv6Groups } from '../api/_lib/ip';
import { BlockedRequestError, validateUrl } from '../api/_lib/ssrf';

/**
 * The security suite.
 *
 * §9.3 names the metadata scraper as the only meaningful attack surface in the
 * product, so these tests are written as an attacker's checklist rather than as
 * coverage. Each case is a real technique for getting a URL fetcher to talk to
 * something it should not.
 */

const blocked = (ip: string): boolean => !classifyIp(ip).allowed;

describe('IPv4 parsing', () => {
  it('parses canonical dotted quads', () => {
    expect(ipv4ToInt('0.0.0.0')).toBe(0);
    expect(ipv4ToInt('127.0.0.1')).toBe(0x7f000001);
    expect(ipv4ToInt('255.255.255.255')).toBe(0xffffffff);
    expect(ipv4ToInt('8.8.8.8')).toBe(0x08080808);
  });

  it('rejects octal notation rather than normalising it', () => {
    // The OS resolver reads 0177.0.0.1 as 127.0.0.1; a naive parseInt reads it
    // as 177.0.0.1, which is public. That differential is the bypass.
    expect(ipv4ToInt('0177.0.0.1')).toBeNull();
    expect(ipv4ToInt('010.0.0.1')).toBeNull();
  });

  it('rejects short-form, hex and overflowing notations', () => {
    expect(ipv4ToInt('127.1')).toBeNull();
    expect(ipv4ToInt('2130706433')).toBeNull();
    expect(ipv4ToInt('0x7f.0.0.1')).toBeNull();
    expect(ipv4ToInt('127.0.0.256')).toBeNull();
    expect(ipv4ToInt('127.0.0.1.1')).toBeNull();
    expect(ipv4ToInt('')).toBeNull();
  });
});

describe('IPv4 range classification', () => {
  it('blocks loopback', () => {
    expect(blocked('127.0.0.1')).toBe(true);
    expect(blocked('127.255.255.254')).toBe(true);
  });

  it('blocks the cloud metadata endpoint', () => {
    // The single most exploited SSRF target in existence.
    expect(blocked('169.254.169.254')).toBe(true);
    expect(classifyIp('169.254.169.254').reason).toContain('metadata');
  });

  it('blocks all RFC1918 private space', () => {
    for (const ip of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.1'])
      expect(blocked(ip)).toBe(true);
  });

  it('does not over-block the edges of private ranges', () => {
    // 172.15.x and 172.32.x are public; a /12 mistakenly written as a /8 or
    // /16 would wrongly capture them.
    expect(blocked('172.15.255.255')).toBe(false);
    expect(blocked('172.32.0.0')).toBe(false);
    expect(blocked('11.0.0.1')).toBe(false);
    expect(blocked('9.255.255.255')).toBe(false);
  });

  it('blocks carrier-grade NAT, link-local, multicast and reserved space', () => {
    expect(blocked('100.64.0.1')).toBe(true);
    expect(blocked('169.254.1.1')).toBe(true);
    expect(blocked('224.0.0.1')).toBe(true);
    expect(blocked('240.0.0.1')).toBe(true);
    expect(blocked('255.255.255.255')).toBe(true);
    expect(blocked('0.0.0.0')).toBe(true);
  });

  it('allows ordinary public addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '142.250.185.78', '93.184.216.34'])
      expect(blocked(ip)).toBe(false);
  });
});

describe('IPv6 parsing', () => {
  it('expands :: to eight groups', () => {
    expect(ipv6Groups('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups('2001:db8::1')).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups('fe80::1%eth0')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  });

  it('handles a trailing dotted-quad tail', () => {
    expect(ipv6Groups('::ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
  });

  it('rejects malformed addresses', () => {
    expect(ipv6Groups('1::2::3')).toBeNull();
    expect(ipv6Groups('12345::1')).toBeNull();
    expect(ipv6Groups('1:2:3:4:5:6:7')).toBeNull();
  });
});

describe('IPv6 classification', () => {
  it('blocks loopback, unspecified, ULA, link-local and multicast', () => {
    expect(blocked('::1')).toBe(true);
    expect(blocked('::')).toBe(true);
    expect(blocked('fc00::1')).toBe(true);
    expect(blocked('fd12:3456::1')).toBe(true);
    expect(blocked('fe80::1')).toBe(true);
    expect(blocked('ff02::1')).toBe(true);
    expect(blocked('2001:db8::1')).toBe(true);
  });

  it('allows public IPv6', () => {
    expect(blocked('2606:4700:4700::1111')).toBe(false);
    expect(blocked('2a00:1450:4009:81f::200e')).toBe(false);
  });

  it('unwraps IPv4-mapped addresses and judges them by IPv4 rules', () => {
    // Without unwrapping, ::ffff:169.254.169.254 reaches the metadata endpoint
    // through a notation the IPv4 filter never sees.
    expect(embeddedIpv4([0, 0, 0, 0, 0, 0xffff, 0xa9fe, 0xa9fe])).toBe(0xa9fea9fe);
    expect(blocked('::ffff:169.254.169.254')).toBe(true);
    expect(blocked('::ffff:127.0.0.1')).toBe(true);
    expect(blocked('::ffff:10.0.0.1')).toBe(true);
    // A mapped *public* address is still fine.
    expect(blocked('::ffff:8.8.8.8')).toBe(false);
  });

  it('unwraps NAT64 and 6to4 embeddings', () => {
    expect(blocked('64:ff9b::127.0.0.1')).toBe(true);
    expect(blocked('64:ff9b::169.254.169.254')).toBe(true);
    // 6to4 embedding 10.0.0.1 -> 2002:0a00:0001::
    expect(blocked('2002:a00:1::1')).toBe(true);
  });

  it('default-denies anything unparseable', () => {
    expect(blocked('not-an-ip')).toBe(true);
    expect(blocked('')).toBe(true);
  });
});

describe('validateUrl', () => {
  const rejects = (url: string): void => {
    expect(() => validateUrl(url)).toThrow(BlockedRequestError);
  };

  it('accepts ordinary http and https URLs', () => {
    expect(validateUrl('https://example.com/post').hostname).toBe('example.com');
    // The URL constructor normalises a default port to '', which is why the
    // allowlist has to accept the empty string as well as '80' and '443'.
    expect(validateUrl('http://example.com:80/x').port).toBe('');
    expect(validateUrl('https://example.com:443/x').port).toBe('');
  });

  it('allows only http and https schemes', () => {
    rejects('file:///etc/passwd');
    rejects('gopher://example.com/');
    rejects('ftp://example.com/');
    rejects('data:text/html,<script>alert(1)</script>');
    rejects('javascript:alert(1)');
  });

  it('rejects embedded credentials', () => {
    // Only ever an attempt to authenticate to something internal, and they
    // must not reach logs either.
    rejects('https://admin:hunter2@example.com/');
  });

  it('rejects non-web ports, which are the interesting ones internally', () => {
    rejects('http://example.com:22/');
    rejects('http://example.com:6379/');
    rejects('http://example.com:11211/');
    rejects('http://example.com:8080/');
  });

  it('rejects private and loopback IP literals without touching DNS', () => {
    rejects('http://127.0.0.1/');
    rejects('http://169.254.169.254/latest/meta-data/');
    rejects('http://10.0.0.1/');
    rejects('http://[::1]/');
    rejects('http://[::ffff:169.254.169.254]/');
  });

  it('rejects localhost by name, which may never reach a resolver', () => {
    rejects('http://localhost/');
    rejects('http://LOCALHOST:80/');
    rejects('http://foo.localhost/');
  });

  it('rejects octal-encoded loopback', () => {
    rejects('http://0177.0.0.1/');
  });

  it('rejects unparseable input', () => {
    rejects('not a url');
    rejects('');
  });

  it('keeps the public message free of internal detail', () => {
    // A blind SSRF is still an SSRF: differing error text turns the endpoint
    // into a port scanner.
    try {
      validateUrl('http://169.254.169.254/');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(BlockedRequestError);
      const e = error as BlockedRequestError;
      expect(e.publicMessage).not.toContain('169.254');
      expect(e.publicMessage).not.toMatch(/private|loopback|link-local/i);
      // The real reason is still available for server-side logging.
      expect(e.reason).toContain('169.254');
    }
  });
});
