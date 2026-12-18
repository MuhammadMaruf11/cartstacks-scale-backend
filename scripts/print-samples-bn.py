# 12CB sample generator helper: renders text lines that contain Bengali with HarfBuzz shaping (PIL + raqm) into transparent PNGs.
# ONLY used for the SAMPLE PDFs (the sandbox has no PDF library with complex-script shaping); production PDFs are shaped by PDFKit/fontkit.
import json, sys
from PIL import Image, ImageDraw, ImageFont
jobs = json.load(open(sys.argv[1]))
S = 4
out = []
for j in jobs:
    f = ImageFont.truetype('assets/fonts/FreeSansBold.ttf' if j['bold'] else 'assets/fonts/FreeSans.ttf', int(round(j['size'] * S)), layout_engine=ImageFont.Layout.RAQM)
    w = int(f.getlength(j['text'])) + 4
    h = int(j['size'] * S * 1.5)
    im = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(im).text((2, int(j['size'] * S * 0.1)), j['text'], font=f, fill=j['color'])
    im.save(j['path'])
    out.append({'path': j['path'], 'w': w / S, 'h': h / S})
json.dump(out, open(sys.argv[2], 'w'))
