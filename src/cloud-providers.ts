export const cloudProviders = {
  quark: { name: '夸克网盘', ready: true, help: 'https://www.quark.cn/documents/help/quark-drive-skill' },
  onedrive: { name: 'OneDrive', ready: true, help: 'https://learn.microsoft.com/entra/identity-platform/scenario-desktop-app-configuration' },
  dropbox: { name: 'Dropbox', ready: true, help: 'https://www.dropbox.com/developers' },
} as const;
export type CloudProviderId = keyof typeof cloudProviders;
