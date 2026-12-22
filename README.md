# Hisaab

A credit ledger for a local shop: who owes what, with a WhatsApp reminder in one tap.
Plain HTML, CSS and JavaScript. No build step and no server.

- `index.html`, `style.css`: the page
- `app.js`: ledger, storage, import, export
- `ocr.js`: reads the amount from a payment screenshot, inside the browser
- `strings.js`: English and Telugu labels

Customers and entries are kept in the browser's localStorage, pictures in IndexedDB.
They stay on that one browser and are not sent anywhere.

Reading a screenshot downloads [tesseract.js](https://github.com/naptha/tesseract.js) from jsDelivr the first time.
