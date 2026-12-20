# Add approved knowledge documents here

The bot indexes `.md` and `.txt` files in this folder and its subfolders for retrieval-augmented answers. Keep each file focused on verified information, use headings for separate topics, and update it when facts change.

Do not add API keys, passwords, private customer data, or information you are not authorized to send to Google Gemini. The retrieved text is sent to Gemini along with the user's question.

Profile details in `bot.config.json` and approved FAQs in `src/data/faq.js` are indexed automatically. The generated embedding cache is stored under `DATA_DIR` and is rebuilt when the knowledge sources change.
