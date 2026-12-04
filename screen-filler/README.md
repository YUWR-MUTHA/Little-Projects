# Screen Filler

Copies information from a PDF on your screen into a website or program, even when the PDF is
a scanned picture and you can't select its text.

You drag a box around each piece of information. Screen Filler reads the text in the box,
lets you check it, then clicks each box on the website and pastes the text in.
Everything runs on your computer: nothing is uploaded, and there's no account or API key.

## Get it

Download **ScreenFiller.exe** from the
[Screen Filler release](https://github.com/YUWR-MUTHA/Little-Projects/releases/tag/screen-filler)
and double-click it. You don't need to install anything. Windows may say "Windows protected your PC"
because the app isn't signed. Click **More info**, then **Run anyway**. It takes a few seconds to start.

## Set up a layout (once per website form)

A *layout* is the list of things to copy for one website form, plus where each one goes.
You start with two, **Layout 1** and **Layout 2**. Use **Rename** to give them better names.

1. Open the website form the way you normally fill it in. Keep the window in the same place
   and at the same size every time, and don't scroll it.
2. Click **Add field** and type a name, such as *Name* or *Policy number*.
3. The screen freezes. Click the box on the website where that field should be pasted.
4. Repeat for each field. Put them in the order you want to fill them, using **Move up** and **Move down**.

**Show spots** marks every saved spot on your screen so you can check them.
If the website moves, select the field and click **Set spot** again.

**Settings** (or double-click a field) lets you choose, for each field:
- whether to erase what's already in the box first (on by default),
- whether to join several lines into one (on by default; turn it off for an address box, for example),
- whether to press Tab or Enter after pasting.

## Fill in a form

1. Put the PDF and the website side by side, or on two screens, so the PDF doesn't cover
   the spots on the website.
2. Pick the layout, then click **▶ Fill in** or press **Ctrl+Alt+F** from anywhere.
3. For each field, drag a box around its value in the PDF. Press **Esc** to skip a field,
   or right-click to stop.
4. A window shows what was read next to a picture of what you boxed. Fix any mistakes, then click **Paste**.

Fields you left blank are skipped, so they don't erase anything on the website.
To stop pasting part way through, move the mouse quickly into a corner of the screen.

## Grab text

**Grab text** (or **Ctrl+Alt+G**) reads the text in one box and copies it, so you can paste it
anywhere with Ctrl+V.

## Tips

- Zoom the PDF in so the text is large and clear. Bigger text gets read more accurately.
- Draw the box a little bigger than the text. If it cuts letters off, they'll be misread.
- Always check the values in the review window before pasting, especially numbers.

## Run from source

You need Python 3.12 (rapidocr_onnxruntime 1.4.4 doesn't support 3.13):

```bash
pip install -r requirements.txt
```

```bash
python screen_filler.py
```

Layouts are saved in `%APPDATA%\ScreenFiller\layouts.json`.
