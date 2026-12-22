using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// A non-activating native panel over the foreground browser's player.
sealed class FetchXPlayer : Form {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    struct RECT { public int Left, Top, Right, Bottom; }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get { var p = base.CreateParams; p.ExStyle |= 0x08000080; return p; }
    }

    readonly ContextMenuStrip menu = new ContextMenuStrip();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    volatile string incoming;
    string previous;
    double[] state;
    IntPtr browser;
    int dismissed;
    int selection;
    bool hover;

    FetchXPlayer() {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        DoubleBuffered = true;
        Cursor = Cursors.Hand;
        BackColor = Color.FromArgb(20, 38, 57);
        ForeColor = Color.White;
        Font = new Font("Segoe UI", 9, FontStyle.Bold);
        MouseEnter += delegate { hover = true; Invalidate(); };
        MouseLeave += delegate { hover = false; Invalidate(); };
        MouseDown += OpenOptions;
        menu.ShowImageMargin = false;
        menu.Font = new Font("Segoe UI", 10);
        menu.Closed += delegate { selection = 0; };
        timer.Interval = 80;
        timer.Tick += delegate { RefreshPosition(); };
        timer.Start();
    }

    protected override void OnPaint(PaintEventArgs e) {
        var box = ClientRectangle;
        if (hover) e.Graphics.Clear(Color.FromArgb(12, 94, 137));
        TextRenderer.DrawText(e.Graphics, "\u2193  Download this video  \u25BE", Font, box,
            ForeColor, TextFormatFlags.VerticalCenter | TextFormatFlags.HorizontalCenter);
        e.Graphics.DrawLine(Pens.DeepSkyBlue, 0, Height - 1, Width, Height - 1);
    }

    void OpenOptions(object sender, MouseEventArgs args) {
        if (state == null || menu.Visible) return;
        selection = (int)state[0];
        int token = selection;
        menu.Items.Clear();
        int[] options = state[1] == 1 ? new int[] {0, 2160, 1080, 720, 480, 360} : new int[] {0};
        foreach (int q in options) {
            int quality = q;
            string label = q > 0 ? "Prefer " + q + "p" : options.Length == 1 ? "Original file" : "Best available";
            menu.Items.Add("Download  \u00B7  " + label, null, delegate {
                if (state == null || token != state[0]) return;
                Console.WriteLine(token + " " + quality);
                Console.Out.Flush();
            });
        }
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Hide button", null, delegate { dismissed = token; Hide(); });
        menu.Show(this, new Point(Width, Height), ToolStripDropDownDirection.BelowLeft);
    }

    void RefreshPosition() {
        string line = incoming;
        if (line == "exit") { Application.ExitThread(); return; }
        if (line != previous) {
            previous = line;
            if (line == null || line == "hide") { state = null; menu.Close(); Hide(); return; }
            var values = line.Split(' ');
            if (values.Length != 15 && values.Length != 16) return;
            var next = Array.ConvertAll(values, s => double.Parse(s, CultureInfo.InvariantCulture));
            if (state == null || next[0] != state[0]) { menu.Close(); browser = IntPtr.Zero; Hide(); }
            state = next;
        }
        var v = state;
        if (v == null || dismissed == v[0] || selection != 0) return;
        IntPtr hwnd = GetForegroundWindow();
        RECT rect;
        if (hwnd == IntPtr.Zero || !GetWindowRect(hwnd, out rect)) { Hide(); return; }
        double scale = GetDpiForWindow(hwnd) / 96.0;
        if (scale <= 0) { Hide(); return; }
        if (browser == IntPtr.Zero) {
            int pid;
            GetWindowThreadProcessId(hwnd, out pid);
            try {
                using (var process = Process.GetProcessById(pid)) {
                    string name = process.ProcessName.ToLowerInvariant();
                    if (name != "chrome" && name != "msedge" && name != "brave") return;
                }
            } catch { return; }
            if (Math.Abs((rect.Right - rect.Left) / scale - v[4]) > 45 ||
                Math.Abs((rect.Bottom - rect.Top) / scale - v[5]) > 45) return;
            browser = hwnd;
        }
        if (browser != hwnd) { Hide(); return; }
        double zoom = v[14] / scale;
        double viewport = v.Length == 16 && v[15] > 0 ? v[15] : 1;
        double leftEdge = v[6] / viewport, topEdge = v[7] / viewport;
        double right = Math.Min(v[8] / viewport, leftEdge + v[12] * zoom);
        double top = Math.Max(topEdge, topEdge + v[11] * zoom);
        double bottom = Math.Min(v[9] / viewport, topEdge + v[13] * zoom);
        if (bottom - top < 70 || right - Math.Max(leftEdge, leftEdge + v[10] * zoom) < 190) {
            Hide(); return;
        }
        Rectangle nextBounds = new Rectangle(rect.Left + (int)((right - 185) * scale),
            rect.Top + (int)((top + 9) * scale), (int)(176 * scale), (int)(31 * scale));
        if (Bounds != nextBounds) Bounds = nextBounds;
        if (!Visible) Show();
    }

    void ReadInput() {
        string line;
        while ((line = Console.ReadLine()) != null) incoming = line;
        incoming = "exit";
    }

    [STAThread] static void Main() {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Application.EnableVisualStyles();
        using (var panel = new FetchXPlayer()) {
            new Thread(panel.ReadInput) { IsBackground = true }.Start();
            Application.Run();
        }
    }
}
