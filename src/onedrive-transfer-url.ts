const transferDomains = ['1drv.com', 'sharepoint.com', 'onedrive.live.com', 'storage.live.com', 'livefilestore.com'];

export function oneDriveTransferUrl(raw: string, error: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(error); }
  const trusted = url.hostname === 'my.microsoftpersonalcontent.com'
    || transferDomains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) throw new Error(error);
  if (!trusted) throw new Error(`${error}（未识别的服务器：${url.hostname}）`);
  return url;
}
