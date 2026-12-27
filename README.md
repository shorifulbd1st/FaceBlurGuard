# Face Blur Guard

A Chrome extension that finds faces in the images and videos on web pages and blurs only the faces of females whose estimated age is 10 or older. Men, younger children, backgrounds and text stay as they are. The AI runs entirely on your own computer.

[বাংলায় install করার নিয়ম](#বাংলা-নির্দেশনা)

## How it works

- Images stay hidden until they have been checked, so a face does not flash on screen before it is blurred.
- Only an ellipse around the face is blurred, not the whole image.
- A face aged 10 or more is blurred only if the AI finds it more likely female than male.
- **Videos** are checked a few times per second while they play, less often when nothing moves or nothing is blurred, and blurred ellipses follow the faces.
- To save power, images are checked only when they are near the visible part of the page, and the AI is unloaded after 5 minutes without work.

### Accuracy

Measured on 199 labelled faces (age 10 or older) from the FairFace validation set that were not used for tuning:

| | Women missed | Men blurred by mistake |
| --- | --- | --- |
| Large faces | 5.0% | 2.5% |
| Faces shrunk to 28 px | 10.0% | 5.0% |

These were measured with an earlier, more cautious setting. With the current one, expect fewer men blurred by mistake and more women missed. It has not been measured again.

This covers only telling women and men apart in faces that were found. Faces that are not found at all are not counted.

## Privacy

- Face detection is 100% local. No image, image address or result is sent to the developer or to any third party.
- There are no analytics, no tracking and no remotely loaded code. The AI models are bundled with the extension.
- To check an image, the extension downloads it again from the website that already hosts it. For images from another site this is first tried without cookies. If an image can only be loaded with your login, or comes from your own home or office network, the page never receives a copy: the image is blurred completely if it needs blurring.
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
- When a video starts, all of it is blurred until the AI answers, for at most 8 seconds (1.5 seconds once the AI is running).
- In videos, a new face can be visible for a moment before it is blurred. Very small faces are missed, and copy-protected videos (such as Netflix) cannot be checked.
- CSS background images (such as the "Up next" card on YouTube), `<canvas>`, SVG images and images inside Shadow DOM are not covered.
- Images under 60 px, or shown lower or narrower than 50 px on the page, are skipped, and so are faces under 12 px.
- In an animated GIF or WebP only the first frame is checked. If it is blurred, the animation stops.
- An image that cannot be checked, or that takes more than about 15 seconds, is shown without blur.
- The AI starts with the first image after Chrome starts or after 5 minutes without work, which takes about 5 seconds, or up to 15 seconds on computers without WebGPU. Until then, images stay hidden.
- On a page with many large photos, the images appear one after another and not all at once.

## Development

`extension/` is ready to use as it is. Node.js is needed only for these commands:

```
npm install
npm test             # serves the test page at http://localhost:8080
npm run copy-human   # copies the Human library and face detection model into extension/
npm run make-icons   # draws the icons again
```

## Credits

- [Human](https://github.com/vladmandic/human) by Vladimir Mandic, MIT License. The license text is in [extension/lib/human.LICENSE.txt](extension/lib/human.LICENSE.txt). The bundled copy has two small changes, made by `scripts/copy-human.mjs`: the source map link and the default CDN address were removed.
- [FairFace](https://github.com/dchen236/FairFace) age and gender model by Kimmo Kärkkäinen and Jungseock Joo, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), from the ONNX version by [yakhyo](https://github.com/yakhyo/fairface-onnx). Changed by `scripts/convert-fairface.mjs`: converted to 8-bit weights, and the race output was removed.
- The test page links to photos from [Unsplash](https://unsplash.com/license).

---

## বাংলা নির্দেশনা

এই extension website-এর ছবি ও video-তে মুখ খুঁজে বের করে এবং শুধু ১০ বছর বা তার বেশি বয়সী নারীদের মুখ blur করে। সব কাজ আপনার নিজের computer-এ হয়, কোনো ছবি বাইরে পাঠানো হয় না।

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
- **এই site-এ বন্ধ রাখো:** শুধু ওই site-এ extension বন্ধ থাকে। নিচের তালিকা থেকে মুছলে আবার চালু হয়।

### সীমাবদ্ধতা

- AI কখনো ১০০% নির্ভুল নয়। বয়স ও লিঙ্গ শুধু চেহারা দেখে করা অনুমান।
- Video-তে নতুন মুখ blur হওয়ার আগে এক মুহূর্ত দেখা যেতে পারে।
- Chrome চালু করার পর AI তৈরি হতে প্রায় ৫ সেকেন্ড (পুরোনো computer-এ ১৫ সেকেন্ড পর্যন্ত) লাগে, ততক্ষণ ছবি লুকানো থাকে।
- CSS background image এবং খুব ছোট ছবি (৬০px-এর কম) পরীক্ষা করা হয় না।
- কোনো ছবি পরীক্ষা করা না গেলে সেটি blur ছাড়াই দেখা যাবে।
