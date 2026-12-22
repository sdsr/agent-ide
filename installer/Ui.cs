// Windows of the launcher, the installer and the app window, in the app's colours (src/ui/styles.css), and the way they
// come to the front. C# 5 (the csc.exe that ships with Windows).
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

static class Ui
{
    public static readonly Color Bg = Color.FromArgb(0x0f, 0x11, 0x17);      // --bg
    public static readonly Color Panel = Color.FromArgb(0x15, 0x19, 0x22);   // --panel
    public static readonly Color Panel2 = Color.FromArgb(0x1b, 0x20, 0x30);  // --panel-2
    public static readonly Color Line2 = Color.FromArgb(0x32, 0x3a, 0x4d);   // --line-2
    public static readonly Color Text = Color.FromArgb(0xe3, 0xe7, 0xef);    // --text
    public static readonly Color Text2 = Color.FromArgb(0xa4, 0xad, 0xbf);   // --text-2
    public static readonly Color Accent = Color.FromArgb(0x6e, 0xa8, 0xfe);  // --accent
    public static readonly Color Primary = Color.FromArgb(0x3d, 0x6f, 0xd1); // --accent-2 (primary buttons)
    public static readonly Color Warn = Color.FromArgb(0xf0, 0xb4, 0x4c);    // --warn
    public static readonly Color Err = Color.FromArgb(0xf0, 0x71, 0x78);     // --err

    public enum Kind { Info, Question, Warning, Error }

    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, IntPtr pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint to, bool on);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);

    /// <summary>Dark title bar in the given colour. Windows versions without these attributes keep their own.</summary>
    public static void StyleTitleBar(IntPtr hwnd, Color caption)
    {
        try
        {
            int on = 1;
            DwmSetWindowAttribute(hwnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, ref on, 4);
            int colorref = caption.R | (caption.G << 8) | (caption.B << 16);
            DwmSetWindowAttribute(hwnd, 35 /* DWMWA_CAPTION_COLOR */, ref colorref, 4);
        }
        catch { }
    }

    /// <summary>
    /// Puts a window in front of the others and gives it the keyboard. Windows hands the foreground only to the program the
    /// user is working in, and these windows are started by the hidden server or a launcher that has already exited, so
    /// this joins the foreground window's input queue for the moment. The window is raised over the others either way
    /// (always-on-top on and straight off again: it is never left on top of everything).
    /// </summary>
    public static void BringToFront(Form f)
    {
        IntPtr h = f.Handle;
        if (IsIconic(h)) ShowWindow(h, 9 /* SW_RESTORE */);
        f.TopMost = true;
        f.TopMost = false;
        IntPtr fg = GetForegroundWindow();
        if (fg == h) return;
        uint mine = GetCurrentThreadId();
        uint theirs = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, IntPtr.Zero);
        bool joined = theirs != 0 && theirs != mine && AttachThreadInput(mine, theirs, true);
        try
        {
            BringWindowToTop(h);
            SetForegroundWindow(h);
            f.Activate();
        }
        finally
        {
            if (joined) AttachThreadInput(mine, theirs, false);
        }
    }

    /// <summary>Lets the next window any program opens take the foreground (call it while this program has it).</summary>
    public static void LetNextWindowForward()
    {
        try { AllowSetForegroundWindow(-1 /* ASFW_ANY */); } catch { }
    }

    static float Scale(Control c)
    {
        using (Graphics g = c.CreateGraphics()) return g.DpiX / 96f;
    }

    static int Px(float s, int v) { return (int)Math.Round(v * s); }

    static Form NewForm(string title)
    {
        Form f = new Form();
        f.Text = title;
        f.FormBorderStyle = FormBorderStyle.FixedDialog;
        f.MaximizeBox = false;
        f.MinimizeBox = false;
        f.ShowIcon = false;
        f.StartPosition = FormStartPosition.CenterScreen;
        f.BackColor = Panel;
        f.ForeColor = Text;
        f.Font = new Font("Malgun Gothic", 9.5f);
        f.AutoScaleMode = AutoScaleMode.None;
        f.HandleCreated += delegate { StyleTitleBar(f.Handle, Panel); };
        f.Shown += delegate { BringToFront(f); };
        return f;
    }

    static Button NewButton(string text, bool primary, float s)
    {
        Button b = new Button();
        b.Text = text;
        b.FlatStyle = FlatStyle.Flat;
        b.UseVisualStyleBackColor = false;
        b.BackColor = primary ? Primary : Panel2;
        b.ForeColor = primary ? Color.White : Text;
        b.FlatAppearance.BorderColor = primary ? Primary : Line2;
        b.FlatAppearance.MouseOverBackColor = primary ? Color.FromArgb(0x4a, 0x7d, 0xe0) : Color.FromArgb(0x23, 0x29, 0x3b);
        b.FlatAppearance.MouseDownBackColor = primary ? Color.FromArgb(0x35, 0x62, 0xba) : Line2;
        b.AutoSize = true;
        b.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        b.MinimumSize = new Size(Px(s, 84), Px(s, 30));
        b.Padding = new Padding(Px(s, 10), 0, Px(s, 10), 0);
        b.Margin = new Padding(Px(s, 8), 0, 0, 0);
        b.Cursor = Cursors.Hand;
        return b;
    }

    /// <summary>
    /// A message in the app's colours, in place of MessageBox (which can't be themed). With yesNo it asks 예/아니요 and
    /// returns true for 예; Enter answers 예 and Esc or the close box 아니요. Otherwise it shows 확인 and returns true.
    /// </summary>
    public static bool Ask(string text, string title, Kind kind, bool yesNo)
    {
        using (Form f = NewForm(title))
        {
            float s = Scale(f);
            TableLayoutPanel t = new TableLayoutPanel();
            t.AutoSize = true;
            t.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            t.ColumnCount = 2;
            t.RowCount = 2;
            t.Padding = new Padding(Px(s, 20), Px(s, 18), Px(s, 20), Px(s, 16));
            t.BackColor = Panel;

            Label icon = new Label();
            icon.AutoSize = true;
            icon.Font = new Font("Segoe UI Symbol", 15f);
            icon.Text = kind == Kind.Error ? "\u2716" : kind == Kind.Warning ? "\u26A0" : kind == Kind.Question ? "?" : "\u2139";
            icon.ForeColor = kind == Kind.Error ? Err : kind == Kind.Warning ? Warn : Accent;
            icon.Margin = new Padding(0, 0, Px(s, 12), 0);

            Label msg = new Label();
            msg.AutoSize = true;
            msg.MaximumSize = new Size(Px(s, 440), 0);
            msg.Text = text;
            msg.ForeColor = Text;
            msg.Margin = new Padding(0, Px(s, 3), 0, Px(s, 18));

            FlowLayoutPanel buttons = new FlowLayoutPanel();
            buttons.AutoSize = true;
            buttons.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            buttons.FlowDirection = FlowDirection.RightToLeft;
            buttons.Dock = DockStyle.Fill;
            buttons.WrapContents = false;
            buttons.Margin = new Padding(0);

            Button ok = NewButton(yesNo ? "예" : "확인", true, s);
            ok.DialogResult = DialogResult.Yes;
            Button no = null;
            if (yesNo)
            {
                no = NewButton("아니요", false, s);
                no.DialogResult = DialogResult.No;
            }
            // Right to left: the first added sits on the right.
            if (no != null) buttons.Controls.Add(no);
            buttons.Controls.Add(ok);

            t.Controls.Add(icon, 0, 0);
            t.Controls.Add(msg, 1, 0);
            t.Controls.Add(buttons, 0, 1);
            t.SetColumnSpan(buttons, 2);
            f.Controls.Add(t);
            f.AutoSize = true;
            f.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            f.MinimumSize = new Size(Px(s, 340), 0);
            f.AcceptButton = ok;
            f.CancelButton = no ?? ok;
            f.Shown += delegate { ok.Focus(); };
            DialogResult r = f.ShowDialog();
            return !yesNo || r == DialogResult.Yes;
        }
    }

    /// <summary>
    /// A small window that says what is happening, with a moving bar while it works. Alt+F4 doesn't close it: the work
    /// behind it would be cut off halfway. EndProgress does.
    /// </summary>
    public static Form Progress(string text, out Label status)
    {
        Form f = NewForm(Common.AppName);
        f.ControlBox = false;
        float s = Scale(f);
        int w = Px(s, 380);
        f.ClientSize = new Size(w + Px(s, 40), Px(s, 100));

        Label l = new Label();
        l.Text = text;
        l.ForeColor = Text;
        l.AutoEllipsis = true;
        l.SetBounds(Px(s, 20), Px(s, 22), w, Px(s, 24));

        Panel track = new Panel();
        track.BackColor = Panel2;
        track.SetBounds(Px(s, 20), Px(s, 60), w, Px(s, 6));
        Panel bar = new Panel();
        bar.BackColor = Accent;
        int barW = w / 4;
        bar.SetBounds(-barW, 0, barW, track.Height);
        track.Controls.Add(bar);

        Timer tick = new Timer();
        tick.Interval = 20;
        tick.Tick += delegate
        {
            int x = bar.Left + Math.Max(2, w / 90);
            if (x > w) x = -barW;
            bar.Left = x;
        };
        f.Shown += delegate { tick.Start(); };
        f.FormClosing += delegate (object o, FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing && f.Tag == null) e.Cancel = true;
        };
        f.FormClosed += delegate { tick.Stop(); tick.Dispose(); };

        f.Controls.Add(l);
        f.Controls.Add(track);
        status = l;
        return f;
    }

    public static void EndProgress(Form f)
    {
        f.Tag = "done";
        f.Close();
    }
}
