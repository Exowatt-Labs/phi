using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
namespace Exowatt.Phi.Setup
{
    public sealed class SetupForm : Form
    {
        private static readonly Color Ink = Color.FromArgb(27, 31, 42);
        private static readonly Color Muted = Color.FromArgb(96, 103, 117);
        private static readonly Color Accent = Color.FromArgb(255, 114, 18);
        private readonly Panel body = new Panel();
        private readonly Label title = new Label(), subtitle = new Label(), status = new Label();
        private readonly Label[] steps = new Label[3];
        private readonly Button next = new Button(), back = new Button(), cancel = new Button();
        private readonly TextBox key = new TextBox();
        private readonly ComboBox models = new ComboBox();
        private readonly ProgressBar progress = new ProgressBar();
        private readonly CheckBox launch = new CheckBox();
        private CancellationTokenSource operation;
        private PhiRuntime runtime;
        private int stage;
        private bool catalogReady, verified, busy;
        private string verifiedKey, verifiedModel;

        public SetupForm()
        {
            Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            Text = "Phi Setup"; Font = new Font("Segoe UI", 10);
            StartPosition = FormStartPosition.CenterScreen; ClientSize = new Size(880, 740);
            MinimumSize = new Size(840, 700); AutoScaleDimensions = new SizeF(96, 96); AutoScaleMode = AutoScaleMode.Dpi;
            BackColor = Color.White;
            var frame = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1 };
            frame.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 190));
            frame.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            Controls.Add(frame);
            var rail = new Panel { Dock = DockStyle.Fill, BackColor = Color.FromArgb(17, 19, 26) };
            frame.Controls.Add(rail, 0, 0);
            var brand = Label("phi", 30, Color.White); brand.Location = new Point(28, 30); brand.AutoSize = true;
            rail.Controls.Add(brand);
            var byline = Label("by Exowatt", 10, Color.FromArgb(172, 180, 193));
            byline.Location = new Point(30, 92); byline.AutoSize = true; rail.Controls.Add(byline);
            var names = new[] { "1   Your workspace", "2   Your connection", "3   Ready to work" };
            for (var i = 0; i < 3; i++)
            {
                steps[i] = Label(names[i], 11, Color.FromArgb(172, 180, 193));
                steps[i].Location = new Point(28, 180 + i * 62); steps[i].AutoSize = true;
                rail.Controls.Add(steps[i]);
            }
            var railFoot = Label("WINDOWS\nMade for your workflow.", 9, Color.FromArgb(172, 180, 193));
            railFoot.Dock = DockStyle.Bottom; railFoot.Height = 70; railFoot.Padding = new Padding(28, 0, 0, 10);
            rail.Controls.Add(railFoot);
            var content = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(32, 32, 32, 22),
                ColumnCount = 1, RowCount = 6 };
            content.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            content.RowStyles.Add(new RowStyle(SizeType.Absolute, 65));
            content.RowStyles.Add(new RowStyle(SizeType.Absolute, 74));
            content.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            content.RowStyles.Add(new RowStyle(SizeType.Absolute, 90));
            content.RowStyles.Add(new RowStyle(SizeType.Absolute, 16));
            content.RowStyles.Add(new RowStyle(SizeType.Absolute, 54));
            frame.Controls.Add(content, 1, 0);
            title.Font = new Font("Segoe UI", 24, FontStyle.Bold); title.ForeColor = Ink; title.Dock = DockStyle.Fill;
            subtitle.Font = Font; subtitle.ForeColor = Muted; subtitle.Dock = DockStyle.Fill;
            body.Dock = DockStyle.Fill; body.AutoScroll = true;
            status.ForeColor = Muted; status.Dock = DockStyle.Fill; status.AccessibleName = "Setup status";
            progress.Dock = DockStyle.Fill; progress.Style = ProgressBarStyle.Marquee; progress.Visible = false;
            content.Controls.Add(title, 0, 0); content.Controls.Add(subtitle, 0, 1);
            content.Controls.Add(body, 0, 2); content.Controls.Add(status, 0, 3); content.Controls.Add(progress, 0, 4);
            var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft,
                WrapContents = false, Padding = new Padding(0, 10, 0, 0) };
            StyleButton(next, true); StyleButton(back, false); StyleButton(cancel, false);
            next.Width = 174; back.Text = "Back"; cancel.Text = "Set up later";
            buttons.Controls.Add(next); buttons.Controls.Add(back); buttons.Controls.Add(cancel);
            content.Controls.Add(buttons, 0, 5);
            next.Click += async (_, __) => await AdvanceAsync();
            back.Click += (_, __) => { if (!busy && stage > 0) ShowStage(stage - 1); };
            cancel.Click += (_, __) => { if (busy) operation?.Cancel(); else Close(); };
            FormClosing += (_, e) =>
            {
                if (!busy) return; operation?.Cancel(); e.Cancel = true;
                status.Text = "Stopping setup safely. Your existing work is retained…";
            };
            FormClosed += (_, __) => { key.Clear(); verifiedKey = null; };
            Shown += (_, __) => ShowStage(stage);
            DpiChanged += (_, __) => { if (!busy) ShowStage(stage); };
            AcceptButton = next; CancelButton = cancel;
            ShowStage(0);
        }
        private static Label Label(string text, float size, Color color) => new Label {
            Text = text, Font = new Font("Segoe UI", size), ForeColor = color };
        private static void StyleButton(Button b, bool primary)
        {
            b.Height = 38; b.Width = 112; b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = primary ? 0 : 1;
            b.FlatAppearance.BorderColor = Color.FromArgb(213, 218, 225);
            b.BackColor = primary ? Accent : Color.White; b.ForeColor = Ink;
            b.Margin = new Padding(8, 0, 0, 0); b.UseVisualStyleBackColor = false;
        }
        private int D(int value) => (int)Math.Round(value * DeviceDpi / 96.0);
        private Label Paragraph(string text, int y, int height)
        {
            var l = Label(text, 11, Ink); l.SetBounds(0, D(y), Math.Max(D(300), body.ClientSize.Width - D(30)), D(height));
            l.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right; body.Controls.Add(l); return l;
        }
        private void ShowStage(int value)
        {
            stage = value; body.Controls.Clear(); status.Text = ""; back.Enabled = value > 0;
            for (var i = 0; i < 3; i++) steps[i].ForeColor = i == value ? Accent : Color.FromArgb(172, 180, 193);
            if (value == 0)
            {
                title.Text = "Set up Phi for Windows.";
                subtitle.Text = "Set up Phi, connect your own LiteLLM key, and verify everything before you begin.";
                Paragraph("A workspace of your own", 6, 30).Font = new Font(Font, FontStyle.Bold);
                Paragraph("Phi runs directly on Windows, with a private connection for your account. Existing Phi configuration and sessions stay in place.", 48, 74);
                Paragraph("What you’ll need", 148, 30).Font = new Font(Font, FontStyle.Bold);
                Paragraph("• Windows 11 and Git for Windows\n• An Exowatt network or VPN connection\n• Your individual LiteLLM key", 191, 90);
                Paragraph("If IT deployed Phi, the app is already installed. These next steps belong to your Windows account.", 292, 65).ForeColor = Muted;
                next.Text = "Prepare workspace";
            }
            else if (value == 1)
            {
                title.Text = "Connect your LiteLLM key.";
                subtitle.Text = "Use the LiteLLM key minted for you. Setup checks your access before saving it.";
                Paragraph("LiteLLM API key", 4, 28);
                key.SetBounds(0, D(37), Math.Max(D(280), body.ClientSize.Width - D(110)), D(32)); key.Font = new Font("Segoe UI", 12);
                key.UseSystemPasswordChar = true; key.AccessibleName = "LiteLLM API key";
                key.TextChanged -= KeyChanged; key.TextChanged += KeyChanged; body.Controls.Add(key);
                var reveal = new CheckBox { Text = "Show", AutoSize = true, Location = new Point(key.Right + D(12), D(41)) };
                reveal.CheckedChanged += (_, __) => key.UseSystemPasswordChar = !reveal.Checked; body.Controls.Add(reveal);
                var saved = new LinkLabel { Text = "Use my saved connection", AutoSize = true, Location = new Point(0, D(78)) };
                saved.LinkClicked += (_, __) =>
                {
                    try { key.Text = SecretStore.Get() ?? ""; status.Text = key.Text.Length == 0 ? "No saved connection yet. Paste your new key." : "Saved connection loaded for this check."; }
                    catch (SetupException ex) { status.Text = ex.Message; }
                };
                body.Controls.Add(saved);
                Paragraph("Coding model", 118, 28);
                models.SetBounds(0, D(150), body.ClientSize.Width - D(30), D(32)); models.DropDownStyle = ComboBoxStyle.DropDownList;
                models.Enabled = catalogReady; models.AccessibleName = "Coding model"; body.Controls.Add(models);
                Paragraph("First check your key to load the models it can use. Then choose a model and verify Phi with a disposable test file. No project files are sent.", 198, 68).ForeColor = Muted;
                Paragraph("Saved only in Windows Credential Manager for:\n" + WindowsIdentity.GetCurrent().Name, 280, 54).ForeColor = Muted;
                next.Text = catalogReady ? "Verify Phi" : "Check key"; key.Focus();
            }
            else
            {
                title.Text = "Your connection is verified.";
                subtitle.Text = "The checks passed. Save this connection to finish setting up Phi for your account.";
                Paragraph("✓  Your Phi workspace is prepared\n\n✓  Your key can access the selected coding model\n\n✓  Phi read the disposable check file successfully", 4, 160);
                Paragraph("Selected model: " + verifiedModel, 178, 50);
                Paragraph("Your key stays in your Windows credentials. Machine installation and MDM logs contain no key. Updates and uninstall retain your personal workspace.", 241, 82).ForeColor = Muted;
                launch.Text = "Open Phi when setup finishes"; launch.Checked = true; launch.AutoSize = true;
                launch.Location = new Point(0, D(341)); body.Controls.Add(launch);
                next.Text = "Save & finish";
            }
        }
        private void KeyChanged(object sender, EventArgs e)
        {
            catalogReady = false; verified = false; verifiedKey = null; models.Items.Clear();
            models.Enabled = false; if (stage == 1) next.Text = "Check key";
        }
        private async Task AdvanceAsync()
        {
            if (busy) return;
            var closeWhenDone = false;
            busy = true; body.Enabled = false; next.Enabled = back.Enabled = false; cancel.Text = "Cancel check";
            progress.Visible = true; operation = new CancellationTokenSource();
            var reporter = new Progress<string>(text => status.Text = text);
            try
            {
                if (stage == 0)
                {
                    status.Text = "Checking installed files…";
                    runtime = await Task.Run(() => new PhiRuntime(AppDomain.CurrentDomain.BaseDirectory));
                    await runtime.PrepareAsync(reporter, operation.Token);
                    ShowStage(1);
                }
                else if (stage == 1 && !catalogReady)
                {
                    status.Text = "Checking your key and available models…";
                    using (var gateway = new GatewayClient())
                    {
                        var ids = await gateway.ModelsAsync(key.Text, operation.Token);
                        foreach (var id in ids) models.Items.Add(id);
                        models.SelectedItem = models.Items.Contains("auto") ? "auto" : models.Items[0];
                        catalogReady = true; models.Enabled = true; next.Text = "Verify Phi";
                        status.Text = "Key accepted. Choose your coding model, then verify Phi.";
                    }
                }
                else if (stage == 1)
                {
                    var model = models.SelectedItem as string;
                    using (var gateway = new GatewayClient())
                        await gateway.ProbeAsync(key.Text, model, operation.Token);
                    await runtime.VerifyAsync(key.Text, model, reporter, operation.Token);
                    verified = true; verifiedKey = key.Text; verifiedModel = model; ShowStage(2);
                }
                else
                {
                    if (!verified || verifiedKey != key.Text) throw new SetupException("Check your connection before saving it.");
                    await runtime.SaveConnectionAsync(verifiedKey, verifiedModel, operation.Token);
                    key.Clear(); verifiedKey = null;
                    if (launch.Checked) Process.Start(new ProcessStartInfo(
                        Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "phi.exe")) { UseShellExecute = true });
                    closeWhenDone = true;
                }
            }
            catch (OperationCanceledException) { status.Text = "Setup stopped safely. You can retry when you’re ready."; }
            catch (SetupException ex) { status.Text = ex.Message; }
            catch { status.Text = "Setup could not finish this step. Your existing work is retained. Retry or contact IT."; }
            finally
            {
                busy = false; body.Enabled = true; progress.Visible = false; next.Enabled = true; back.Enabled = stage > 0;
                cancel.Text = "Set up later"; operation.Dispose(); operation = null;
            }
            if (closeWhenDone) Close();
        }
    }
}
