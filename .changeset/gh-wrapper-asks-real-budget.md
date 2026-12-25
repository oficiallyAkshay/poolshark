---
"poolshark": patch
---

The gh wrapper no longer rests a GitHub App for 30 minutes after one refused call: it asks GitHub for the App's real budget, and an App with calls left rests for one minute.
