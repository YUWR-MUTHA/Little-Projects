"""Screen Filler: read text off your screen and paste it into another spot on your screen.

Drag a box around text in a PDF (even a scanned one), the app reads it with OCR,
then clicks the spot you saved on a website or program and pastes it there.
"""

import ctypes
import json
import os
import queue
import sys
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import messagebox, simpledialog, ttk

# Make screen coordinates line up with real pixels on scaled (125%, 150%...) Windows displays.
# This has to happen before any window is created.
if sys.platform == "win32":
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass

import mss

_MSS = getattr(mss, "MSS", None) or mss.mss
import numpy as np
import pyautogui
import pyperclip
from PIL import Image, ImageEnhance, ImageTk

APP_NAME = "Screen Filler"
VERSION = "1.0.0"
AFTER_CHOICES = {"nothing": "Nothing", "tab": "Press Tab", "enter": "Press Enter"}

pyautogui.PAUSE = 0.05
pyautogui.FAILSAFE = True  # slam the mouse into a screen corner to stop a paste run


# ---------------------------------------------------------------- settings ---

def config_path() -> Path:
    base = os.environ.get("APPDATA") or str(Path.home() / ".config")
    folder = Path(base) / "ScreenFiller"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / "layouts.json"


def default_config():
    return {
        "current": 0,
        "layouts": [{"name": "Layout 1", "fields": []}, {"name": "Layout 2", "fields": []}],
    }


def load_config():
    try:
        data = json.loads(config_path().read_text(encoding="utf-8"))
        if data.get("layouts"):
            return data
    except Exception:
        pass
    return default_config()


def save_config(data):
    tmp = config_path().with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(config_path())


# --------------------------------------------------------------------- OCR ---

class Reader:
    """Loads the OCR engine in the background so the window opens instantly."""

    def __init__(self):
        self._engine = None
        self._error = None
        self._ready = threading.Event()
        threading.Thread(target=self._load, daemon=True).start()

    def _load(self):
        try:
            from rapidocr_onnxruntime import RapidOCR
            self._engine = RapidOCR()
        except Exception as e:  # pragma: no cover - shown to the user
            self._error = e
        self._ready.set()

    def read(self, img: Image.Image) -> str:
        self._ready.wait()
        if self._engine is None:
            raise RuntimeError(f"The text reader failed to start: {self._error}")
        img = img.convert("RGB")
        # Small text reads much better when enlarged, and padding helps text at the edges.
        scale = 1
        if img.height < 120:
            scale = 3
        elif img.height < 300:
            scale = 2
        if scale > 1:
            img = img.resize((img.width * scale, img.height * scale), Image.LANCZOS)
        padded = Image.new("RGB", (img.width + 40, img.height + 40), "white")
        padded.paste(img, (20, 20))
        result, _ = self._engine(np.array(padded)[:, :, ::-1])
        return join_lines(result or [])


def join_lines(result):
    """Put OCR word boxes back into reading order: top to bottom, left to right."""
    items = []
    for box, text, _score in result:
        ys = [p[1] for p in box]
        xs = [p[0] for p in box]
        items.append({"top": min(ys), "bottom": max(ys), "left": min(xs), "text": text.strip()})
    items.sort(key=lambda i: (i["top"], i["left"]))
    lines = []
    for it in items:
        mid = (it["top"] + it["bottom"]) / 2
        for line in lines:
            if line["top"] <= mid <= line["bottom"]:
                line["items"].append(it)
                break
        else:
            lines.append({"top": it["top"], "bottom": it["bottom"], "items": [it]})
    out = []
    for line in lines:
        words = [i["text"] for i in sorted(line["items"], key=lambda i: i["left"]) if i["text"]]
        if words:
            out.append(" ".join(words))
    return "\n".join(out)


# ------------------------------------------------------------ screen stuff ---

class Shot:
    """A screenshot of every monitor together, plus where it sits on the desktop."""

    def __init__(self):
        with _MSS() as sct:
            mon = sct.monitors[0]
            raw = sct.grab(mon)
        self.left, self.top = mon["left"], mon["top"]
        self.image = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")

    def crop(self, rect):
        x1, y1, x2, y2 = rect
        return self.image.crop((x1 - self.left, y1 - self.top, x2 - self.left, y2 - self.top))


class Overlay:
    """Full-screen frozen picture of the desktop for drawing a box or picking a spot.

    mode "box"   -> returns (x1, y1, x2, y2) in screen pixels, "skip" or None (cancel)
    mode "point" -> returns (x, y), or None
    mode "show"  -> just shows markers until a click or key
    """

    def __init__(self, root, shot, mode, prompt, markers=()):
        self.result = None
        self.shot, self.mode = shot, mode
        self.start = None
        self.rect_id = None

        top = self.win = tk.Toplevel(root)
        top.overrideredirect(True)
        w, h = shot.image.size
        top.geometry(f"{w}x{h}+{shot.left}+{shot.top}")
        top.attributes("-topmost", True)
        top.configure(cursor="crosshair" if mode != "show" else "arrow")

        bg = shot.image
        if mode == "point" or mode == "show":
            bg = ImageEnhance.Brightness(bg).enhance(0.75)
        self.photo = ImageTk.PhotoImage(bg)
        c = self.canvas = tk.Canvas(top, width=w, height=h, highlightthickness=0, bd=0)
        c.pack()
        c.create_image(0, 0, image=self.photo, anchor="nw")

        for label, x, y in markers:
            cx, cy = x - shot.left, y - shot.top
            c.create_oval(cx - 9, cy - 9, cx + 9, cy + 9, outline="#ff3b30", width=3)
            c.create_line(cx - 14, cy, cx + 14, cy, fill="#ff3b30", width=2)
            c.create_line(cx, cy - 14, cx, cy + 14, fill="#ff3b30", width=2)
            t = c.create_text(cx + 16, cy - 16, text=label, anchor="w", fill="white",
                              font=("Segoe UI", 12, "bold"))
            bb = c.bbox(t)
            c.create_rectangle(bb[0] - 4, bb[1] - 2, bb[2] + 4, bb[3] + 2, fill="#ff3b30", outline="")
            c.tag_raise(t)

        # Prompt banner on the monitor the mouse is on.
        mx, my = top.winfo_pointerx() - shot.left, top.winfo_pointery() - shot.top
        mon_left, mon_top, mon_w = self._monitor_at(mx + shot.left, my + shot.top)
        bx = mon_left - shot.left + mon_w // 2
        by = mon_top - shot.top + 40
        t = c.create_text(bx, by, text=prompt, fill="white", font=("Segoe UI", 15, "bold"),
                          justify="center")
        bb = c.bbox(t)
        c.create_rectangle(bb[0] - 18, bb[1] - 10, bb[2] + 18, bb[3] + 10, fill="#1f2937",
                           outline="#f59e0b", width=2)
        c.tag_raise(t)

        c.bind("<ButtonPress-1>", self._press)
        c.bind("<B1-Motion>", self._drag)
        c.bind("<ButtonRelease-1>", self._release)
        c.bind("<ButtonPress-3>", lambda e: self._finish(None))
        top.bind("<Escape>", lambda e: self._finish("skip" if mode == "box" else None))
        if mode == "show":
            top.bind("<Key>", lambda e: self._finish(None))

        top.update_idletasks()
        top.lift()
        top.focus_force()
        c.focus_set()
        c.bind("<Escape>", lambda e: self._finish("skip" if mode == "box" else None))
        top.grab_set()
        root.wait_window(top)

    @staticmethod
    def _monitor_at(x, y):
        with _MSS() as sct:
            for m in sct.monitors[1:]:
                if m["left"] <= x < m["left"] + m["width"] and m["top"] <= y < m["top"] + m["height"]:
                    return m["left"], m["top"], m["width"]
            m = sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]
            return m["left"], m["top"], m["width"]

    def _press(self, e):
        if self.mode == "show":
            return self._finish(None)
        if self.mode == "point":
            return self._finish((e.x + self.shot.left, e.y + self.shot.top))
        self.start = (e.x, e.y)
        self.rect_id = self.canvas.create_rectangle(e.x, e.y, e.x, e.y, outline="#ff3b30", width=2)

    def _drag(self, e):
        if self.start and self.rect_id:
            self.canvas.coords(self.rect_id, self.start[0], self.start[1], e.x, e.y)

    def _release(self, e):
        if not self.start:
            return
        x1, x2 = sorted((self.start[0], e.x))
        y1, y2 = sorted((self.start[1], e.y))
        self.start = None
        if x2 - x1 < 4 or y2 - y1 < 4:  # a click, not a box: let them try again
            self.canvas.delete(self.rect_id)
            return
        L, T = self.shot.left, self.shot.top
        self._finish((x1 + L, y1 + T, x2 + L, y2 + T))

    def _finish(self, value):
        self.result = value
        try:
            self.win.grab_release()
        except tk.TclError:
            pass
        self.win.destroy()


def paste_at(x, y, text, clear_first, after):
    pyperclip.copy(text)
    pyautogui.click(x, y)
    time.sleep(0.2)
    if clear_first:
        pyautogui.hotkey("ctrl", "a")
    pyautogui.hotkey("ctrl", "v")
    time.sleep(0.15)
    if after == "tab":
        pyautogui.press("tab")
    elif after == "enter":
        pyautogui.press("enter")


# ---------------------------------------------------------------------- UI ---

class FieldDialog(simpledialog.Dialog):
    def __init__(self, parent, field):
        self.field = dict(field)
        super().__init__(parent, "Field settings")

    def body(self, f):
        ttk.Label(f, text="Name:").grid(row=0, column=0, sticky="w", pady=3)
        self.name = tk.StringVar(value=self.field["name"])
        e = ttk.Entry(f, textvariable=self.name, width=30)
        e.grid(row=0, column=1, sticky="we", pady=3)
        self.clear = tk.BooleanVar(value=self.field.get("clear", True))
        ttk.Checkbutton(f, text="Erase what's already in the box before pasting",
                        variable=self.clear).grid(row=1, column=0, columnspan=2, sticky="w", pady=3)
        self.oneline = tk.BooleanVar(value=self.field.get("one_line", True))
        ttk.Checkbutton(f, text="Join lines into one line", variable=self.oneline).grid(
            row=2, column=0, columnspan=2, sticky="w", pady=3)
        ttk.Label(f, text="After pasting:").grid(row=3, column=0, sticky="w", pady=3)
        self.after = tk.StringVar(value=AFTER_CHOICES[self.field.get("after", "nothing")])
        ttk.Combobox(f, textvariable=self.after, values=list(AFTER_CHOICES.values()),
                     state="readonly", width=15).grid(row=3, column=1, sticky="w", pady=3)
        return e

    def apply(self):
        self.field["name"] = self.name.get().strip() or self.field["name"]
        self.field["clear"] = self.clear.get()
        self.field["one_line"] = self.oneline.get()
        self.field["after"] = {v: k for k, v in AFTER_CHOICES.items()}[self.after.get()]
        self.result = self.field


class App:
    def __init__(self):
        self.cfg = load_config()
        self.reader = Reader()
        self.events = queue.Queue()
        self.busy = False

        root = self.root = tk.Tk()
        root.title(APP_NAME)
        root.attributes("-topmost", True)
        root.minsize(420, 360)
        try:
            ttk.Style().theme_use("vista" if sys.platform == "win32" else "clam")
        except tk.TclError:
            pass

        pad = {"padx": 8, "pady": 4}
        top = ttk.Frame(root)
        top.pack(fill="x", **pad)
        ttk.Label(top, text="Layout:").pack(side="left")
        self.layout_var = tk.StringVar()
        self.layout_box = ttk.Combobox(top, textvariable=self.layout_var, state="readonly", width=22)
        self.layout_box.pack(side="left", padx=6)
        self.layout_box.bind("<<ComboboxSelected>>", self.on_layout_pick)
        ttk.Button(top, text="New", width=6, command=self.new_layout).pack(side="left")
        ttk.Button(top, text="Rename", width=7, command=self.rename_layout).pack(side="left", padx=2)
        ttk.Button(top, text="Delete", width=6, command=self.delete_layout).pack(side="left")

        mid = ttk.Frame(root)
        mid.pack(fill="both", expand=True, **pad)
        cols = ("spot", "after")
        tree = self.tree = ttk.Treeview(mid, columns=cols, height=8, selectmode="browse")
        tree.heading("#0", text="Field")
        tree.heading("spot", text="Paste spot")
        tree.heading("after", text="Then")
        tree.column("#0", width=170)
        tree.column("spot", width=110)
        tree.column("after", width=90)
        tree.pack(side="left", fill="both", expand=True)
        tree.bind("<Double-1>", lambda e: self.edit_field())

        side = ttk.Frame(mid)
        side.pack(side="left", fill="y", padx=(8, 0))
        for text, cmd in [("Add field", self.add_field), ("Set spot", self.set_spot),
                          ("Settings", self.edit_field), ("Move up", lambda: self.move(-1)),
                          ("Move down", lambda: self.move(1)), ("Remove", self.remove_field),
                          ("Show spots", self.show_spots)]:
            ttk.Button(side, text=text, command=cmd, width=11).pack(pady=2)

        run = ttk.Frame(root)
        run.pack(fill="x", **pad)
        self.fill_btn = tk.Button(run, text="▶  Fill in   (Ctrl+Alt+F)", command=self.fill,
                                  bg="#f59e0b", fg="black", activebackground="#fbbf24",
                                  font=("Segoe UI", 11, "bold"), relief="flat", pady=6)
        self.fill_btn.pack(side="left", fill="x", expand=True)
        tk.Button(run, text="Grab text\n(Ctrl+Alt+G)", command=self.grab_to_clipboard,
                  font=("Segoe UI", 9), relief="groove").pack(side="left", padx=(6, 0))

        self.status = tk.StringVar(value="Loading the text reader…")
        ttk.Label(root, textvariable=self.status, foreground="#555", wraplength=440).pack(
            fill="x", padx=8, pady=(0, 8))

        self.refresh()
        self.start_hotkeys()
        root.after(100, self.poll_events)
        threading.Thread(target=self._wait_reader, daemon=True).start()

    # ----- data helpers
    @property
    def layout(self):
        return self.cfg["layouts"][self.cfg["current"]]

    def selected_index(self):
        sel = self.tree.selection()
        return int(sel[0]) if sel else None

    def save(self):
        save_config(self.cfg)
        self.refresh()

    def refresh(self, select=None):
        names = [l["name"] for l in self.cfg["layouts"]]
        self.cfg["current"] = min(self.cfg["current"], len(names) - 1)
        self.layout_box["values"] = names
        self.layout_var.set(names[self.cfg["current"]])
        keep = select if select is not None else self.selected_index()
        self.tree.delete(*self.tree.get_children())
        for i, f in enumerate(self.layout["fields"]):
            spot = f"{f['x']}, {f['y']}" if f.get("x") is not None else "⚠ not set"
            self.tree.insert("", "end", iid=str(i), text=f["name"],
                             values=(spot, AFTER_CHOICES[f.get("after", "nothing")]))
        if keep is not None and str(keep) in self.tree.get_children():
            self.tree.selection_set(str(keep))

    def _wait_reader(self):
        self.reader._ready.wait()
        msg = ("Ready. Add the fields for this layout, set where each one gets pasted, then press Fill in."
               if self.reader._engine else f"Text reader failed to load: {self.reader._error}")
        self.events.put(lambda: self.status.set(msg))

    # ----- hotkeys (run on another thread, handed to Tk through a queue)
    def start_hotkeys(self):
        try:
            from pynput import keyboard
            hk = keyboard.GlobalHotKeys({
                "<ctrl>+<alt>+f": lambda: self.events.put(self.fill),
                "<ctrl>+<alt>+g": lambda: self.events.put(self.grab_to_clipboard),
            })
            hk.daemon = True
            hk.start()
        except Exception:
            pass  # buttons still work

    def poll_events(self):
        try:
            while True:
                self.events.get_nowait()()
        except queue.Empty:
            pass
        self.root.after(100, self.poll_events)

    # ----- layouts
    def on_layout_pick(self, _e=None):
        self.cfg["current"] = self.layout_box.current()
        self.save()

    def new_layout(self):
        name = simpledialog.askstring(APP_NAME, "Name for the new layout:", parent=self.root)
        if name and name.strip():
            self.cfg["layouts"].append({"name": name.strip(), "fields": []})
            self.cfg["current"] = len(self.cfg["layouts"]) - 1
            self.save()

    def rename_layout(self):
        name = simpledialog.askstring(APP_NAME, "New name:", initialvalue=self.layout["name"],
                                      parent=self.root)
        if name and name.strip():
            self.layout["name"] = name.strip()
            self.save()

    def delete_layout(self):
        if len(self.cfg["layouts"]) == 1:
            messagebox.showinfo(APP_NAME, "You need at least one layout.", parent=self.root)
            return
        if messagebox.askyesno(APP_NAME, f"Delete the layout \"{self.layout['name']}\"?",
                               parent=self.root):
            del self.cfg["layouts"][self.cfg["current"]]
            self.cfg["current"] = 0
            self.save()

    # ----- fields
    def add_field(self):
        name = simpledialog.askstring(
            APP_NAME, "Field name (for example: Name, Date of birth, Policy number):",
            parent=self.root)
        if not name or not name.strip():
            return
        self.layout["fields"].append({"name": name.strip(), "x": None, "y": None,
                                      "clear": True, "one_line": True, "after": "nothing"})
        idx = len(self.layout["fields"]) - 1
        self.save()
        self.tree.selection_set(str(idx))
        self.set_spot()

    def need_selection(self):
        i = self.selected_index()
        if i is None:
            messagebox.showinfo(APP_NAME, "Pick a field in the list first.", parent=self.root)
        return i

    def set_spot(self):
        i = self.need_selection()
        if i is None or self.busy:
            return
        f = self.layout["fields"][i]
        if not messagebox.askokcancel(
                APP_NAME,
                f"Get the website or program on screen the way it will look when you fill it in.\n\n"
                f"Press OK, then click the box where \"{f['name']}\" should be pasted.",
                parent=self.root):
            return
        with self.hidden():
            shot = Shot()
            ov = Overlay(self.root, shot, "point",
                         f"Click where \"{f['name']}\" should be pasted     (Esc = cancel)")
        if ov.result:
            f["x"], f["y"] = ov.result
            self.save()
            self.status.set(f"Saved the paste spot for \"{f['name']}\".")

    def edit_field(self):
        i = self.need_selection()
        if i is None:
            return
        d = FieldDialog(self.root, self.layout["fields"][i])
        if d.result:
            self.layout["fields"][i] = d.result
            self.save()

    def move(self, step):
        i = self.need_selection()
        fields = self.layout["fields"]
        if i is None or not 0 <= i + step < len(fields):
            return
        fields[i], fields[i + step] = fields[i + step], fields[i]
        save_config(self.cfg)
        self.refresh(select=i + step)

    def remove_field(self):
        i = self.need_selection()
        if i is not None and messagebox.askyesno(
                APP_NAME, f"Remove \"{self.layout['fields'][i]['name']}\"?", parent=self.root):
            del self.layout["fields"][i]
            self.save()

    def show_spots(self):
        markers = [(f["name"], f["x"], f["y"]) for f in self.layout["fields"] if f.get("x") is not None]
        if not markers:
            messagebox.showinfo(APP_NAME, "No paste spots are set in this layout yet.", parent=self.root)
            return
        with self.hidden():
            Overlay(self.root, Shot(), "show", "These are the saved paste spots.   Click or press any key to close.",
                    markers)

    # ----- the main jobs
    class _Hidden:
        def __init__(self, app):
            self.app = app

        def __enter__(self):
            self.app.busy = True
            self.app.root.withdraw()
            self.app.root.update()
            time.sleep(0.3)  # let the window finish disappearing before the screenshot

        def __exit__(self, *exc):
            self.app.root.deiconify()
            self.app.root.attributes("-topmost", True)
            self.app.busy = False

    def hidden(self):
        return App._Hidden(self)

    def read_box(self, shot, rect, one_line):
        try:
            text = self.reader.read(shot.crop(rect))
        except Exception as e:
            messagebox.showerror(APP_NAME, str(e), parent=self.root)
            return ""
        return " ".join(text.split()) if one_line else text

    def grab_to_clipboard(self):
        if self.busy:
            return
        with self.hidden():
            shot = Shot()
            ov = Overlay(self.root, shot, "box", "Drag a box around the text to copy     (Esc = cancel)")
            text = ""
            if isinstance(ov.result, tuple):
                self.status.set("Reading…")
                self.root.update()
                text = self.read_box(shot, ov.result, one_line=False)
        if text:
            pyperclip.copy(text)
            self.status.set(f"Copied: {text[:120]}")
        elif isinstance(ov.result, tuple):
            self.status.set("Couldn't find any text in that box.")

    def fill(self):
        if self.busy:
            return
        fields = self.layout["fields"]
        if not fields:
            messagebox.showinfo(APP_NAME, "This layout has no fields yet. Click \"Add field\".",
                                parent=self.root)
            return
        missing = [f["name"] for f in fields if f.get("x") is None]
        if missing:
            messagebox.showinfo(APP_NAME, "Set a paste spot for: " + ", ".join(missing),
                                parent=self.root)
            return

        grabbed = []  # (field, rect)
        with self.hidden():
            shot = Shot()
            for n, f in enumerate(fields, 1):
                ov = Overlay(self.root, shot, "box",
                             f"{n} of {len(fields)}:  drag a box around  {f['name']}\n"
                             f"Esc = skip this one     Right-click = stop")
                if ov.result is None:
                    self.status.set("Stopped.")
                    return
                grabbed.append((f, ov.result if ov.result != "skip" else None))
            self.status.set("Reading…")
        self.root.update()
        values = []
        for f, rect in grabbed:
            values.append(self.read_box(shot, rect, f.get("one_line", True)) if rect else "")
        self.review(shot, grabbed, values)

    def review(self, shot, grabbed, values):
        win = tk.Toplevel(self.root)
        win.title("Check before pasting")
        win.attributes("-topmost", True)
        win.transient(self.root)
        ttk.Label(win, text="Fix anything that was read wrong, then press Paste.",
                  font=("Segoe UI", 10, "bold")).grid(row=0, column=0, columnspan=3, sticky="w",
                                                     padx=10, pady=(10, 6))
        entries, pics = [], []
        for r, ((f, rect), val) in enumerate(zip(grabbed, values), start=1):
            ttk.Label(win, text=f["name"]).grid(row=r, column=0, sticky="nw", padx=10, pady=4)
            if f.get("one_line", True):
                e = ttk.Entry(win, width=50)
                e.insert(0, val)
            else:
                e = tk.Text(win, width=50, height=3, font=("Segoe UI", 9))
                e.insert("1.0", val)
            e.grid(row=r, column=1, sticky="we", pady=4)
            entries.append(e)
            if rect:
                thumb = shot.crop(rect)
                thumb.thumbnail((220, 50))
                p = ImageTk.PhotoImage(thumb)
                pics.append(p)
                tk.Label(win, image=p, relief="solid", bd=1).grid(row=r, column=2, padx=10, pady=4,
                                                                  sticky="w")
            else:
                ttk.Label(win, text="(skipped — left blank)", foreground="#888").grid(
                    row=r, column=2, padx=10, sticky="w")
        win._pics = pics
        win.columnconfigure(1, weight=1)

        def get(e):
            return e.get() if isinstance(e, ttk.Entry) else e.get("1.0", "end-1c")

        def do_paste():
            items = [(f, get(e)) for (f, _), e in zip(grabbed, entries)]
            win.destroy()
            self.paste_all(items)

        btns = ttk.Frame(win)
        btns.grid(row=len(grabbed) + 1, column=0, columnspan=3, sticky="e", padx=10, pady=10)
        skip_blank = tk.BooleanVar(value=True)
        self._skip_blank = skip_blank
        ttk.Checkbutton(btns, text="Don't touch fields left blank", variable=skip_blank).pack(
            side="left", padx=(0, 20))
        ttk.Button(btns, text="Cancel", command=win.destroy).pack(side="right")
        ttk.Button(btns, text="Paste", command=do_paste).pack(side="right", padx=6)
        win.bind("<Return>", lambda e: do_paste() if not isinstance(e.widget, tk.Text) else None)
        self.status.set("Check the values, then press Paste.")
        win.focus_force()
        if entries:
            entries[0].focus_set()

    def paste_all(self, items):
        skip_blank = self._skip_blank.get()
        try:
            old_clip = pyperclip.paste()
        except Exception:
            old_clip = None
        done = 0
        with self.hidden():
            try:
                for f, text in items:
                    if skip_blank and not text.strip():
                        continue
                    paste_at(f["x"], f["y"], text, f.get("clear", True), f.get("after", "nothing"))
                    done += 1
                msg = f"Pasted {done} field(s)."
            except pyautogui.FailSafeException:
                msg = "Stopped (mouse moved into a screen corner)."
        if old_clip is not None:
            try:
                pyperclip.copy(old_clip)
            except Exception:
                pass
        self.status.set(msg)

    def run(self):
        self.root.mainloop()


if __name__ == "__main__":
    App().run()
