/** Mirrors keys.is_local_network_url. URL canonicalizes IPv4 and IPv6 literals. */
export function isLocalNetworkUrl(value?: string | null): boolean {
  try {
    const url = new URL(value || '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port === '0') return false;
    const host = url.hostname.replace(/\.$/, '');
    if (host === 'localhost' || (host.endsWith('.local') && host.split('.').every(label => /^[a-z0-9-]+$/i.test(label)))) return true;
    if (host.startsWith('[')) return host === '[::1]' || /^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
    const [first, second] = host.split('.').map(Number);
    return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168) || (first === 169 && second === 254);
  } catch { return false; }
}
