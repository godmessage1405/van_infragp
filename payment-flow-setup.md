# भिशी ऑनलाइन पेमेंट (Infravan UTR फ्लो) — डिप्लॉय चेकलिस्ट

> दोन zip: `infravan-PG-updated.zip` (pg.infravan.tech सर्व्हर) आणि `bhisi-app-payment-flow.zip` (भिशी ॲप).
> कोणतीही secret (पासवर्ड, key, .env, service-account JSON) Git मध्ये / WhatsApp वर पाठवू नका.

---

## भाग 1 — Infravan सर्व्हर (pg.infravan.tech)

### 1.1 आधी बॅकअप
- `data/` फोल्डर पूर्ण कॉपी करा (`data/youpi_pg.sqlite`, `data/berry_auth/`, `data/backups/`).
- `.env`, `berrysdk.db`, `caddy.exe`, `Caddyfile`, `*.apk`, ssh key फाइल्स **zip मध्ये नाहीत** — तुमच्या जुन्या फोल्डरमधल्याच ठेवा.

### 1.2 नवीन कोड टाका
1. सर्व सर्व्हिसेस थांबवा (`stop.bat` किंवा Control Center).
2. `infravan-PG-updated.zip` जुन्या फोल्डरवर extract करा (overwrite). `.env` आणि `data/` ला हात लावू नका.
3. नवीन npm पॅकेज नाही. `node_modules` नसेल तर: `npm install`.
4. `start.bat` ने पुन्हा सुरू करा. नवीन टेबल्स (`trusted_email_senders`, `utr_claims`) सुरू होताना आपोआप बनतात.

### 1.3 `.env` मध्ये (ऐच्छिक, default चालतात)
```
PUBLIC_CHECKOUT_URL=https://pg.infravan.tech
UTR_QR_MAX_AMOUNT=2000          # ₹2000 पर्यंत QR, त्यावर Copy & Pay
UTR_REQUIRE_EMAIL_AUTH=true     # बँक ईमेल DKIM/DMARC pass असणे आवश्यक (असेच ठेवा)
UTR_VERIFY_WINDOW_MS=900000     # UTR 15 मिनिटे पुन्हा पुन्हा तपासला जातो
```
`JWT_SECRET` आधीपासून `.env` मध्ये असावा (payment-api आणि gmail-observer दोघांनी तोच वापरला पाहिजे).

### 1.4 Merchant Admin मध्ये सेटिंग (https://pg-admin.infravan.tech)
1. **Gmail जोडा**: ज्या Gmail वर बँकेचे "credited" अलर्ट येतात तो Gmail Observer ला connect असावा.
2. **UPI ID**: Active receiving account = कलेक्टरचा UPI ID (ज्या खात्याचे अलर्ट त्या Gmail वर येतात).
3. **Trusted bank emails** (सर्वात महत्त्वाचे): वरच्या मेनूतील **"UTR Links & Trusted Bank Emails"** → बँकेचा अलर्ट पत्ता जसाच्या तसा टाका, उदा. `alerts@hdfcbank.net`.
   - पत्ता कसा शोधायचा: Gmail मध्ये खरा "credited" ईमेल उघडा → From मध्ये `<...>` मधला पत्ता.
   - या यादीबाहेरच्या कोणाच्याही ईमेलने ("₹3000 credited" असे खोटे लिहिले तरी) पेमेंट PAID होणार नाही.
   - यादी रिकामी असेल तर कोणताही UTR verify होणार नाही.
4. **Store Settings → Webhook**:
   - Webhook URL = `https://<तुमचे-भिशी-डोमेन>/api/infravan/webhook`
   - Webhook Secret = नवीन लांब random (उदा. `openssl rand -hex 32`). **हाच** secret भिशीमध्ये `INFRAVAN_WEBHOOK_SECRET` म्हणून टाका.
5. Merchant ID: default `00000000-0000-0000-0000-000000000001` (एकच merchant असेल तर हाच).

### 1.5 सुरक्षा (जरूर करा)
- `pg-api.infravan.tech` (port 6100) थेट इंटरनेटवर उघडा आहे आणि तिथे admin API ला login लागत नाही. भिशीला त्याची गरज नाही — `Caddyfile` मधून `pg-api` चा block काढा किंवा IP-restrict करा.
- नवीन कोडमध्ये `pg.infravan.tech/api/v1/admin/*` आता बंद (404) आहे. Admin फक्त `pg-admin` वरून.

---

## भाग 2 — भिशी ॲप

### 2.1 Environment variables (Vercel / सर्व्हर — फक्त server side)
```
NEXT_PUBLIC_DATA_MODE=firebase
NEXT_PUBLIC_APP_URL=https://<तुमचे-भिशी-डोमेन>
FIREBASE_PROJECT_ID=bhisi-payment-collector
FIREBASE_CLIENT_EMAIL=<service-account JSON मधील client_email>
FIREBASE_PRIVATE_KEY=<service-account JSON मधील private_key, \n सह एकाच ओळीत>
INFRAVAN_API_BASE=https://pg.infravan.tech
INFRAVAN_MERCHANT_ID=00000000-0000-0000-0000-000000000001
INFRAVAN_WEBHOOK_SECRET=<Infravan मधला तोच Webhook Secret>
```
- service-account JSON फाइल Git मध्ये / zip मध्ये टाकू नका; फक्त वरच्या 3 values hosting च्या env मध्ये.
- हे env नसतील तर "Pay" दाबल्यावर जुना "लीडरला कळवा" पर्याय दिसतो (ॲप तुटत नाही).

### 2.2 Redeploy
1. `bhisi-app-payment-flow.zip` मधला कोड (किंवा Git commit) deploy करा.
2. `npm install` → `npm run build` → deploy (Vercel असल्यास push / `vercel --prod`).
3. Firestore rules मध्ये बदल नाही — `deploy:rules` करायची गरज नाही.
4. Demo mode (`NEXT_PUBLIC_DATA_MODE=demo`) पूर्वीसारखाच चालतो.

### 2.3 Flutter wrapper (WebView)
`upi://` लिंक Android ला द्यावी लागते, नाहीतर Copy & Pay ने UPI ॲप उघडणार नाही:
```dart
NavigationDelegate(
  onNavigationRequest: (req) async {
    final uri = Uri.parse(req.url);
    if (uri.scheme != 'http' && uri.scheme != 'https') {
      await launchUrl(uri, mode: LaunchMode.externalApplication); // UPI ॲप chooser
      return NavigationDecision.prevent;
    }
    return NavigationDecision.navigate;
  },
)
```
JavaScript ON ठेवा. पेमेंट पान त्याच WebView मध्ये उघडते; "Back to app" ने परत भिशी पानावर येते.

---

## भाग 3 — टेस्ट कशी करायची

1. **छोटा हप्ता (QR)**: एका टेस्ट सभासदाचा हप्ता ₹10 ठेवा → सभासद म्हणून login → Pay → Infravan पानावर QR दिसला पाहिजे → पेमेंट करा → UTR कॉपी → परत या → "Paid ? Submit UTR" → Paste → Submit → Processing → **Payment successful**. भिशी ॲपमध्ये हप्ता PAID, FINAL पावती, notification.
2. **₹2000 पेक्षा जास्त**: QR नाही; bold रक्कम, UPI ID, "Copy & Pay" → UPI ॲप chooser उघडला पाहिजे.
3. **Partial**: ₹10 पैकी ₹5 भरा → "Your payment is received but it's partial", Paid ✓ ₹5, Remaining ₹5 → "Pay Remaining Amount" → नवीन पान ₹5. भिशी ॲपमध्ये हप्ता PARTIAL, PARTIAL पावती, "Pay remaining ₹5".
4. **खोटा ईमेल**: दुसऱ्या Gmail वरून त्या inbox ला "Rs 10 credited UTR 123456789012" असा ईमेल पाठवा → तो UTR submit करा → verify **होऊ नये** ("couldn't verify").
5. **तोच UTR पुन्हा**: आधी वापरलेला UTR दुसऱ्या पेमेंटला टाका → "UTR already used".
6. **चुकीचा UTR**: 11 अंक → "UTR must be exactly 12 digits".
7. Webhook तपासणी: Infravan मध्ये webhook deliveries (DB `webhook_deliveries`) आणि भिशी hosting logs मध्ये `/api/infravan/webhook` 200. पोहोचला नाही तर Infravan 5s, 30s, 2m, 10m, 1h ने पुन्हा पाठवतो.
8. Jackpot भिशी: नवीन सभासदाचा पहिला हप्ता पूर्ण ऑनलाइन भरल्यावर टोकन नंबर आपोआप मिळाले पाहिजेत.

अडचण: Merchant Admin → "UTR Links & Trusted Bank Emails" खाली **Recent UTR claims** मध्ये प्रत्येक UTR ची स्थिती आणि कारण दिसते (उदा. `ONLY_UNTRUSTED_SENDER_MAIL`, `GMAIL_NOT_CONNECTED`, `NOT_FOUND_YET`).
