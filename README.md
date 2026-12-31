# UNO Show 'em No Mercy — Online Multiplayer (Node.js + Socket.IO)

এটি একটি সম্পূর্ণ **ফ্রি-ডিপ্লয়যোগ্য** অনলাইন মাল্টিপ্লেয়ার গেম সার্ভার, যেখানে **Express** গেম ফ্রন্টএন্ড সার্ভ করে এবং **Socket.IO** দিয়ে রিয়েল-টাইমে সর্বোচ্চ ৪ জন বন্ধু যেকোনো বাসা/নেটওয়ার্ক থেকে খেলতে পারে।

## ফাইল কাঠামো
- `server.js` — Authoritative গেম সার্ভার (ডেক, স্ট্যাকিং, ২৫ কার্ড মার্সি, ৭-০ হাত বদল, AI বট, anti-cheat কার্ড মাস্কিং)
- `package.json` — Node.js ডিপেন্ডেন্সি (`express`, `socket.io`)
- `public/index.html` — Arena Edition গেম ফ্রন্টএন্ড (Online Socket.IO + Pass & Play + Solo)

## ফ্রি অনলাইন ডিপ্লয় গাইড (GitHub → Render)
1. **GitHub-এ আপলোড:** এই ফোল্ডারের সব ফাইল (`server.js`, `package.json`, `.gitignore`, `public/index.html`) একটি নতুন GitHub রিপোজিটরিতে পুশ/আপলোড করুন।
2. **Render-এ ডিপ্লয়:** [render.com](https://render.com)-এ লগইন করে **New → Web Service** ক্লিক করুন এবং আপনার GitHub রিপোটি কানেক্ট করুন।
3. **সেটিংস:**
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
4. **Live Link:** ডিপ্লয় শেষ হলে Render একটি `https://your-app.onrender.com` লিঙ্ক দেবে। সেই লিঙ্ক বন্ধুদের পাঠালেই সবাই ব্রাউজারে ঢুকে ৪ ডিজিট কোড দিয়ে খেলতে পারবে!

> **নোট:** Render ফ্রি টিয়ারে ১৫ মিনিট নিষ্ক্রিয় থাকলে সার্ভার স্লিপে যায়; আবার লিঙ্ক খুললে ~১ মিনিটে জেগে ওঠে।

## লোকাল পিসিতে টেস্ট করতে
```bash
npm install
npm start
```
এরপর ব্রাউজারে খুলুন: `http://localhost:3000`
