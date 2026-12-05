using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

static class FileSplitter {
    const int BufferSize = 1024 * 1024;
    static string Part(long index) { return index.ToString("D6") + ".part"; }
    static string Digest(HashAlgorithm sha) {
        sha.TransformFinalBlock(new byte[0], 0, 0);
        return BitConverter.ToString(sha.Hash).Replace("-", "");
    }

    static void Transfer(Stream input, Stream output, long length, byte[] buffer, HashAlgorithm sha) {
        while (length > 0) {
            int count = input.Read(buffer, 0, (int)Math.Min(length, buffer.Length));
            if (count == 0) throw new IOException("文件长度不足。");
            sha.TransformBlock(buffer, 0, count, buffer, 0);
            output.Write(buffer, 0, count);
            length -= count;
        }
    }

    static string Split(string file, long size) {
        if (size <= 0) throw new ArgumentException("分片大小必须大于零。");
        string target = file + ".parts";
        string stage = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
        Directory.CreateDirectory(stage);
        try {
            using (var input = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var sha = SHA256.Create()) {
                long length = input.Length;
                long remaining = length;
                var buffer = new byte[BufferSize];
                for (long index = 1; remaining > 0; index++) {
                    long count = Math.Min(size, remaining);
                    using (var output = File.Create(Path.Combine(stage, Part(index))))
                        Transfer(input, output, count, buffer, sha);
                    remaining -= count;
                }
                File.WriteAllLines(Path.Combine(stage, "manifest.txt"), new[] {
                    "FILE-SPLITTER-1", Path.GetFileName(file), length.ToString(), size.ToString(), Digest(sha)
                }, Encoding.UTF8);
            }
            Directory.Move(stage, target);
            return target;
        } finally {
            if (Directory.Exists(stage)) Directory.Delete(stage, true);
        }
    }

    static string Merge(string directory, string destination) {
        string[] info = File.ReadAllLines(Path.Combine(directory, "manifest.txt"), Encoding.UTF8);
        long remaining, size;
        if (info.Length != 5 || info[0] != "FILE-SPLITTER-1" ||
            !long.TryParse(info[2], out remaining) || remaining < 0 ||
            !long.TryParse(info[3], out size) || size <= 0)
            throw new IOException("分片清单无效。");
        string stage = destination + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            using (var output = new FileStream(stage, FileMode.CreateNew))
            using (var sha = SHA256.Create()) {
                var buffer = new byte[BufferSize];
                for (long index = 1; remaining > 0; index++) {
                    long count = Math.Min(size, remaining);
                    using (var input = File.OpenRead(Path.Combine(directory, Part(index)))) {
                        if (input.Length != count) throw new IOException("分片大小不符：" + Part(index));
                        Transfer(input, output, count, buffer, sha);
                    }
                    remaining -= count;
                }
                if (!String.Equals(Digest(sha), info[4], StringComparison.OrdinalIgnoreCase))
                    throw new IOException("SHA-256 校验失败，请检查分片。");
            }
            File.Move(stage, destination);
            return destination;
        } finally {
            if (File.Exists(stage)) File.Delete(stage);
        }
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length == 3) {
            try {
                if (args[0] == "split") Split(args[1], checked(long.Parse(args[2]) * 1000000));
                else if (args[0] == "merge") Merge(args[1], args[2]);
                else return 2;
                return 0;
            } catch { return 1; }
        }
        Application.EnableVisualStyles();
        var form = new Form { Text = "文件分割与合并", Width = 460, Height = 230, StartPosition = FormStartPosition.CenterScreen };
        var layout = new FlowLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(18), AutoScroll = true };
        var size = new NumericUpDown { Minimum = 1, Maximum = 1000000, Value = 900, Width = 110 };
        var split = new Button { Text = "选择文件并分割", AutoSize = true };
        var merge = new Button { Text = "选择分片目录并合并", AutoSize = true };
        var status = new Label { Width = 380, Height = 50, Text = "分片与清单请放在同一个目录。" };
        Func<string, Func<string>, Task> run = async (label, action) => {
            layout.Enabled = false;
            status.Text = label;
            try {
                string path = await Task.Run(action);
                status.Text = "完成";
                MessageBox.Show(form, path, "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            } catch (Exception ex) {
                status.Text = "操作失败";
                MessageBox.Show(form, ex.Message, "操作失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            } finally { layout.Enabled = true; }
        };
        form.FormClosing += (sender, e) => { if (!layout.Enabled) e.Cancel = true; };
        split.Click += async (sender, e) => {
            using (var dialog = new OpenFileDialog()) {
                if (dialog.ShowDialog(form) != DialogResult.OK) return;
                long bytes = (long)size.Value * 1000000;
                await run("正在分割…", () => Split(dialog.FileName, bytes));
            }
        };
        merge.Click += async (sender, e) => {
            using (var folder = new FolderBrowserDialog { Description = "选择包含 manifest.txt 的分片目录" }) {
                if (folder.ShowDialog(form) != DialogResult.OK) return;
                using (var save = new SaveFileDialog { OverwritePrompt = false }) {
                    string manifest = Path.Combine(folder.SelectedPath, "manifest.txt");
                    if (File.Exists(manifest)) {
                        try {
                            var lines = File.ReadAllLines(manifest);
                            if (lines.Length == 5) save.FileName = Path.GetFileName(lines[1]);
                        } catch (IOException) {}
                    }
                    if (save.ShowDialog(form) != DialogResult.OK) return;
                    await run("正在合并和校验…", () => Merge(folder.SelectedPath, save.FileName));
                }
            }
        };
        var sizeLabel = new Label { Text = "每片大小（MB）", AutoSize = true, Margin = new Padding(3, 7, 3, 3) };
        layout.Controls.Add(sizeLabel);
        layout.Controls.Add(size);
        layout.SetFlowBreak(size, true);
        layout.Controls.Add(split);
        layout.Controls.Add(merge);
        layout.SetFlowBreak(merge, true);
        layout.Controls.Add(status);
        form.Controls.Add(layout);
        Application.Run(form);
        return 0;
    }
}
