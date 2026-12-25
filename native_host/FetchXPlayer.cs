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
    delegate bool WindowCallback(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder text, int length);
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
    IntPtr checkedWindow;
    long checkAgain;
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

    // MSG 6 gives the initial outer bounds. After a resize the extension can
    // send only MSG 7, whose bottom edge tracks the new window height.
    internal static double MatchScore(double[] v, double x, double y, double width, double height) {
        double viewport = v.Length == 16 && v[15] > 0 ? v[15] : 1;
        double bottom = v[9] / viewport, right = v[8] / viewport;
        double dw = Math.Abs(width - v[4]), dh = Math.Abs(height - v[5]);
        if (bottom > 0 && Math.Abs(height - bottom) <= 24 && right <= width + 20) {
            dh = Math.Min(dh, Math.Abs(height - bottom));
            dw = Math.Min(dw, Math.Abs(width - right));
        }
        if (dw > 45 || dh > 45) return double.PositiveInfinity;
        return dw + dh + Math.Abs(x - v[2]) + Math.Abs(y - v[3]);
    }

    IntPtr FindBrowser(double[] v) {
        double best = double.PositiveInfinity;
        IntPtr match = IntPtr.Zero;
        var cls = new System.Text.StringBuilder(128);
        EnumWindows(delegate(IntPtr h, IntPtr unused) {
            RECT r;
            if (!IsWindowVisible(h) || IsIconic(h) || !GetWindowRect(h, out r)) return true;
            GetClassName(h, cls, cls.Capacity);
            if (cls.ToString() != "Chrome_WidgetWin_1") return true;
            double dpi = GetDpiForWindow(h) / 96.0;
            if (dpi <= 0) return true;
            double score = MatchScore(v, r.Left/dpi, r.Top/dpi, (r.Right-r.Left)/dpi, (r.Bottom-r.Top)/dpi);
            if (double.IsInfinity(score) || score > best || (score == best && h != browser)) return true;
            int pid;
            GetWindowThreadProcessId(h, out pid);
            try {
                using (var process = Process.GetProcessById(pid)) {
                    string name = process.ProcessName.ToLowerInvariant();
                    if (name != "chrome" && name != "msedge" && name != "brave") return true;
                }
            } catch { return true; }
            best = score;
            match = h;
            return true;
        }, IntPtr.Zero);
        return match;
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
            if (state == null || next[0] != state[0]) { menu.Close(); Hide(); }
            checkAgain = 0;
            state = next;
        }
        var v = state;
        if (v == null || dismissed == v[0] || selection != 0) return;
        IntPtr hwnd = GetForegroundWindow();
        RECT rect;
        if (hwnd == IntPtr.Zero || !GetWindowRect(hwnd, out rect)) { Hide(); return; }
        double scale = GetDpiForWindow(hwnd) / 96.0;
        if (scale <= 0) { Hide(); return; }
        long now = Stopwatch.GetTimestamp();
        if (checkedWindow != hwnd || now >= checkAgain) {
            checkedWindow = hwnd;
            checkAgain = now + Stopwatch.Frequency;
            browser = FindBrowser(v);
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
