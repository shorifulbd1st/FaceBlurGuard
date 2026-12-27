# Face Blur Guard

A Chrome extension that finds faces in the images on web pages and blurs only the faces of females whose estimated age is 10 or older. Men, younger children, backgrounds and text stay as they are. The AI runs entirely on your own computer.

[বাংলায় install করার নিয়ম](#বাংলা-নির্দেশনা)

## How it works

- Images stay hidden until they have been checked, so a face does not flash on screen before it is blurred.
- Only an ellipse around the face is blurred, not the whole image.
- **Normal mode** blurs a face aged 10 or more when the AI estimates "female", or "male" with a score below 0.2 (too unsure to tell).
- **Strict mode** blurs every face aged 10 or more unless it is confidently male (score of at least 0.75). An image that cannot be checked is blurred completely.

## Privacy

- Face detection is 100% local. No image, image address or result is sent to the developer or to any third party.
- There are no analytics, no tracking and no remotely loaded code. The AI models are bundled with the extension.
- To check an image, the extension downloads it again from the website that already hosts it. For images from another site this is first tried without cookies.
- Your settings, including the list of sites where the extension is off, are stored in Chrome's own sync storage. If Chrome sync is on, Google syncs them between your devices.

## Install

1. On this page choose **Code → Download ZIP** and extract the file.
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Click **Load unpacked** and choose the **`extension`** folder inside the extracted folder.

Chrome 123 or newer is required.

## Permissions

| Permission | Why it is needed |
| --- | --- |
| `storage` | Saves your settings |
| `offscreen` | Runs the AI once, in a hidden page, for all tabs |
| Access to all sites | Finds images on every page and reads them for checking |

## Known limitations

- The AI makes mistakes. Age and gender are estimates from appearance and can be wrong, especially for small, turned, covered or dark faces. Do not rely on it as a guarantee.
- CSS background images, videos, `<canvas>`, SVG images and images inside Shadow DOM are not covered.
- Images under 60 px are skipped, and so are faces under 12 px.
- In an animated GIF or WebP only the first frame is checked. If it is blurred, the animation stops.
- In normal mode, an image that cannot be checked, or that takes more than about 15 seconds, is shown. Strict mode blurs it instead.
- On a page with many large photos, the images appear one after another and not all at once.

## Development

`extension/` is ready to use as it is. Node.js is needed only for these commands:

```
npm install
npm test             # serves the test page at http://localhost:8080
npm run copy-human   # copies the Human library and models into extension/
npm run make-icons   # draws the icons again
```

## Credits

- [Human](https://github.com/vladmandic/human) by Vladimir Mandic, MIT License. The license text is in [extension/lib/human.LICENSE.txt](extension/lib/human.LICENSE.txt). The bundled copy has two small changes, made by `scripts/copy-human.mjs`: the source map link and the default CDN address were removed.
- The test page links to photos from [Unsplash](https://unsplash.com/license).

---

## বাংলা নির্দেশনা

এই extension website-এর ছবিতে মুখ খুঁজে বের করে এবং শুধু ১০ বছর বা তার বেশি বয়সী নারীদের মুখ blur করে। সব কাজ আপনার নিজের computer-এ হয়, কোনো ছবি বাইরে পাঠানো হয় না।

### Windows-এ install

1. এই GitHub page-এর উপরে সবুজ **Code** button চাপুন, তারপর **Download ZIP** চাপুন।
2. Download হওয়া ZIP file-এ right click করে **Extract All…** দিন। Folder-টি এমন জায়গায় রাখুন যেখান থেকে মুছবেন না।
3. Chrome-এর address bar-এ `chrome://extensions` লিখে Enter চাপুন।
4. উপরে ডান পাশে **Developer mode** চালু করুন।
5. **Load unpacked** চাপুন এবং extract করা folder-এর ভেতরের **`extension`** folder-টি বেছে নিন।
6. আগে থেকে খোলা page-গুলো reload (F5) করুন।

### Popup ব্যবহার

Address bar-এর পাশের puzzle icon থেকে **Face Blur Guard** খুলুন।

- **Extension চালু:** পুরো extension চালু বা বন্ধ করে।
- **Strict mode:** মুখটি পুরুষের কি না AI নিশ্চিত না হলেও blur করে। কোনো ছবি পরীক্ষা করা না গেলে পুরো ছবি blur হয়।
- **Blur কতটা গাঢ়:** হালকা, মাঝারি বা বেশি।
- **এই site-এ বন্ধ রাখো:** শুধু ওই site-এ extension বন্ধ থাকে। নিচের তালিকা থেকে মুছলে আবার চালু হয়।

### সীমাবদ্ধতা

- AI কখনো ১০০% নির্ভুল নয়। বয়স ও লিঙ্গ শুধু চেহারা দেখে করা অনুমান।
- Video, CSS background image এবং খুব ছোট ছবি (৬০px-এর কম) পরীক্ষা করা হয় না।
- Normal mode-এ কোনো ছবি পরীক্ষা করা না গেলে সেটি blur ছাড়াই দেখা যাবে। এটি না চাইলে Strict mode চালু রাখুন।
