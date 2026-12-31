# EasyNotesSync

[中文](README.md)

EasyNotesSync is an Obsidian plugin for synchronizing a vault with a Git repository and storing selected attachments in a cloud drive. Choose the interface language on the main plugin settings page.

Sync works on files; empty folders are not synchronized. A folder is recreated when a file inside it is synchronized.

## Install

Extract the `easynotessync` folder from the release ZIP into your vault’s `.obsidian/plugins/` directory. If the vault uses a custom configuration folder, use its `plugins/` directory. Enable EasyNotesSync under **Community plugins**. To build from source, run `pnpm install` and `pnpm run build`, then use the folder at `dist/easynotessync`.

## Connect and sync

1. In **Settings → EasyNotesSync → Git connection**, choose your Git provider and repository. Choose **Generic Git** for another HTTPS host. If a Windows vault is inside an existing repository, check the detected parent path, remote and branch before connecting. By default, commits from the plugin cover changes inside the vault.
2. Under **Cloud connection**, connect Dropbox, OneDrive, or Quark Drive and select the folder for synced attachments.
3. Review **Sync settings → Storage rules** to choose where reports, notes, images, and attachments go. The first matching rule applies.
4. Open the sidebar and select **Sync** on the **Sync** tab. When conflicts appear, choose **Resolve** in the sidebar to compare versions in an editor tab. Track uploads and downloads under **Transfers** and open **Logs** in plugin settings for the latest 20 sync records.

Disconnect the current cloud drive before switching sync providers. The experimental WebDAV setup can check directory access or test upload and download with a temporary file. Nutstore supports a directory connection test, and Google Drive supports a desktop sign-in test.

GitLab also offers device-code sign-in using a public application ID with device authorization and repository read/write permissions enabled. Enter the repository, branch and application ID, then select **Sign in with GitLab**. If the authorization does not provide a refresh token, sign in again when it expires. This entry point still requires validation with a real account.

## Default storage rules

Under **Sync settings → Storage rules**, rules apply in order. Each file uses the first matching rule.

| Destination | Default match |
| --- | --- |
| Git | Notes, common source files, and images up to 50 MiB |
| Cloud drive | Those file types over 50 MiB and up to 200 MiB, plus PDFs, office documents, ebooks, media, and data files up to 200 MiB |
| Manual transfer | Remaining files up to 200 MiB, including unlisted extensions. Choose the destination under **Transfers** |
| Ignore | Files in hidden folders and files over 200 MiB |

The table applies to new files. Files already stored in Git or a cloud drive have a 10 MiB switching buffer by default. At the 50 MiB boundary, a Git file stays in Git through 60 MiB and a cloud file stays in the cloud down to 40 MiB. This buffer only applies to switches between Git and the cloud.

To review files you ignored under **Manual transfer**, open **Sync settings → Manually ignored files**. Choose **Remove local exclusion** and confirm to apply your storage rules again. The local file and Git ignore rules stay intact.

History supports line and side-by-side comparisons for eligible text files. Files outside the comparison list or above the preview limit show sizes only. The default preview limit is 100 MiB and can be adjusted in settings.

## Transfer settings to another device

- For **EasyNotesSync**, choose **Export JSON** in the plugin and configuration sync settings. It writes `EasyNotesSync.settings.json` to the vault root with your language, routing rules, and sync preferences. Repository bindings and credentials stay on the device. On the receiving device, choose **Import EasyNotesSync settings** and restart Obsidian. You can also enable automatic reading of the file after a successful sync. Changes take effect at the next startup.
- For **Obsidian and other plugins**, choose a backup location and use **Export settings** to select the items to include. Restore the package with **Import settings** in the same section, then restart Obsidian.
