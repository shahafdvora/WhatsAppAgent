# העברת הבוט לשרת Oracle (חינמי)

השרת מריץ את הבוט 24/7 במקום המחשב, כולל SecondCoach ו-Mentally_Coach.
לא פותחים בו אף פורט: הבוט רק יוצא החוצה, לוואטסאפ ולקלוד. ההתחברות לשרת היא
ב-SSH עם מפתח בלבד.

ההעברה חד-פעמית: `upload.ps1` אורז הכול במחשב, מעתיק ישירות לשרת ב-SSH
ומריץ שם את `setup.sh`. הבוט ממשיך כאותו "מכשיר מקושר", כך שלא צריך לקשר מחדש.

## 1. חשבון Oracle Cloud

1. נרשמים ב-https://signup.cloud.oracle.com. כרטיס האשראי משמש לאימות בלבד,
   ושרת שעומד במגבלות ה-Always Free לא מחויב.
2. **Home Region**: אי אפשר לשנות אותו אחר כך, ושרתים חינמיים נוצרים רק בו.
   הכי קרוב: Israel Central (Jerusalem).

## 2. מפתח SSH (PowerShell)

המפתח הוא הדרך היחידה להתחבר לשרת. יוצרים אותו במחשב, ורק החלק הציבורי (`.pub`) עולה ל-Oracle:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null; ssh-keygen -t rsa -b 4096 -f "$env:USERPROFILE\.ssh\oracle-agent.key" -N '""' -C whatsapp-agent
```

העתקת החלק הציבורי ללוח:

```powershell
Get-Content "$env:USERPROFILE\.ssh\oracle-agent.key.pub" | Set-Clipboard
```

## 3. יצירת השרת

Menu ← Compute ← Instances ← **Create instance**:

| שדה | ערך |
|---|---|
| Image | Canonical Ubuntu 24.04 |
| Shape | Ampere ← `VM.Standard.A1.Flex`, **1 OCPU, 6 GB** |
| Networking | Create new virtual cloud network, עם subnet ציבורי |
| SSH keys | Paste public keys ← להדביק (Ctrl+V) |
| Boot volume | ברירת מחדל |

- המגבלה החינמית של Ampere היא 2 OCPU ו-12GB **בסך הכול**. מעליה Oracle משביתה את השרתים.
- הודעת "Out of capacity": אין כרגע שרתי Ampere חינמיים פנויים. בירושלים יש רק Availability Domain אחד,
  אז הדרך היחידה היא לנסות שוב מאוחר יותר (ראו "ניסיון אוטומטי" למטה). לא לשדרג ל-Pay As You Go בשביל זה.
- כשיוצרים רשת חדשה בתוך הטופס, המתג של Public IPv4 נעול. יוצרים את השרת בלעדיו, ואז מוסיפים
  Ephemeral public IP בדף השרת: Networking ← ה-VNIC ← IP administration.
- כשהשרת במצב Running מעתיקים את ה-**Public IP**.

### ניסיון אוטומטי

`retry_create.py` מנסה ליצור את השרת כל 10 דקות: 1 OCPU עם 6GB, ואם אין מקום עם 4GB. שניהם Always Free.
הוא יוצר לכל היותר שרת אחד, וכשהשרת מוכן הוא מכבה את עצמו ומציג הודעה ב-Windows. עובד רק כשהמחשב דולק ומחובר למשתמש.

הכנה חד-פעמית: `oci` בסביבה נפרדת (`python -m venv ~/.oci/venv`, ואז `pip install oci`), ומפתח API שהחלק
הציבורי שלו נוסף בקונסולה (My profile ← Tokens and keys ← Add API key). ההגדרות ב-`~/.oci/config`.

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\oracle\schedule-retry.ps1
```

| מה | איפה |
|---|---|
| יומן הניסיונות | `~/.oci/retry.log` |
| כתובת השרת, אחרי שהצליח | `~/.oci/server-ip.txt` |
| עצירה ומחיקה | אותה פקודה עם `-Remove` |

### בדיקת חיבור

מחליפים את `<IP>`, ועונים yes בפעם הראשונה:

```powershell
ssh -i "$env:USERPROFILE\.ssh\oracle-agent.key" ubuntu@<IP> "uname -m"
```

אמור להופיע `aarch64`.

## 4. טוקן של Claude

לשרת אין דפדפן, אז הוא מתחבר עם טוקן ארוך-טווח מהמנוי שלך. מתיקיית `WhatsAppAgent`:

```powershell
& .\bin\claude.exe setup-token
```

מעתיקים את הטוקן (`sk-ant-oat...`) ושומרים אותו ב-`.env`:

```powershell
powershell -ExecutionPolicy Bypass -File .\set-token.ps1
```

## 5. ההעברה

מוודאים שהבוט לא רץ במחשב, ואז מתיקיית `WhatsAppAgent`:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\oracle\upload.ps1 -Server <IP> -Key "$env:USERPROFILE\.ssh\oracle-agent.key"
```

לוקח 5 עד 10 דקות. הסקריפט:

- עוצר אם הבוט רץ במחשב, או אם חסר הטוקן.
- מעביר את שלושת הפרויקטים, `auth\`, `state.json`, `groups\` ואת מפתחות ה-Firebase.
  לא עוברים: `node_modules`, `bin\`, לוגים, גרפים, דוחות, גיבויים ו-snapshots.
- בשרת: שעון ישראל, Node, Claude Code, Chromium לדוחות, גופנים בעברית,
  `npm ci`, בדיקת חיבור ל-Firestore ולקלוד, ושירות systemd שעולה מחדש לבד אחרי
  קריסה או אתחול.
- בסוף משנה את שם `auth\` במחשב ל-`auth.moved-to-oracle-<תאריך>`, כדי שהפעלה בטעות
  במחשב תבקש קישור חדש ולא תענה במקביל לשרת.

לא רוצים להעביר את הודעות הקבוצות? מוסיפים `-SkipGroups`. השרת יתחיל אז בלי היסטוריה.

## 6. בדיקה

שולחים לבוט הודעה מהמספר שלך. יומן חי:

```powershell
ssh -i "$env:USERPROFILE\.ssh\oracle-agent.key" ubuntu@<IP> "sudo journalctl -u whatsapp-agent -f"
```

## פקודות שימושיות (בתוך השרת)

| מה | פקודה |
|---|---|
| מצב | `sudo systemctl status whatsapp-agent` |
| הפעלה מחדש | `sudo systemctl restart whatsapp-agent` |
| עצירה | `sudo systemctl stop whatsapp-agent` |
| יומן | `sudo journalctl -u whatsapp-agent -n 100` |

## עדכון הסוכן אחרי שינוי בקוד

```powershell
npm run deploy
```

מתיקיית `WhatsAppAgent`. מריץ את הבדיקות, מעתיק לשרת רק קבצים שהשתנו בשלושת הפרויקטים (גם בלי commit),
מחכה שהסוכן יסיים לענות, מפעיל אותו מחדש ומוודא שהתחבר. אם משהו נכשל, הגרסה הקודמת חוזרת לבד.
`.env`, `auth`, `groups`, השיחות והמפתחות לא נשלחים ולא משתנים. קובץ שנמחק במחשב נשאר בשרת.

## התראה כשהסוכן נופל

`watch.ps1` בודק מהמחשב כל 10 דקות, ומציג הודעת Windows אחרי שתי בדיקות כושלות ברצף. הוא מזהה שרת שלא
עונה, סוכן שנעצר, ניתוק מוואטסאפ ותשובה אחרונה שנכשלה ב-Claude. עובד רק כשהמחשב דולק.

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\oracle\watch.ps1 -Install
```

ביטול: אותה פקודה עם `-Remove`. יומן: `~/.oci/watch.log`.

## אם וואטסאפ ניתק את המכשיר

הבוט עוצר ולא מנסה שוב, וביומן מופיעה שורה `STOPPED` עם הקוד והסיבה. 402, 403 או 406 הם
חסימה: פותחים את וואטסאפ בטלפון של הבוט ולא מקשרים מחדש עד שהיא מוסרת. 440: רץ עותק
נוסף של הבוט, עוצרים אותו ומפעילים את השירות שוב. 401 הוא ניתוק, ומקשרים מחדש:

```bash
sudo systemctl stop whatsapp-agent
rm -rf ~/agent/WhatsAppAgent/auth
sudo systemctl start whatsapp-agent
sudo journalctl -u whatsapp-agent -f
```

ביומן יופיע קוד צימוד בן 8 תווים. בטלפון של הבוט: מכשירים מקושרים ← קישור מכשיר ←
קישור באמצעות מספר טלפון.

## הודעות קוליות

התמלול רץ מ-`~/agent/voice` (סביבת Python ומודל של 1.6GB). `setup.sh` לא מתקין אותו. בשרת:

```bash
sudo apt-get install -y python3-venv && mkdir -p ~/agent/voice/model && cd ~/agent/voice
python3 -m venv venv && venv/bin/pip install faster-whisper==1.2.1 "av<17"
```

ומהמחשב מעתיקים ל-`~/agent/voice/model` את חמשת הקבצים של `ivrit-ai/whisper-large-v3-turbo-ct2`
ומפעילים את השירות מחדש. בלי התיקייה הזאת הבוט עובד כרגיל ומבקש לכתוב.

## שווה לדעת

- **שרת שעומד בטלה**: Oracle רשאית לעצור שרת חינמי אם במשך 7 ימים ה-CPU, הרשת
  והזיכרון שלו כולם מתחת ל-20%. בוט שמחכה להודעות יכול לעמוד בזה. לפי דיווחים,
  לפני שעוצרים נשלח מייל אזהרה, והשרת נעצר ולא נמחק, אז אפשר להדליק אותו שוב
  מהקונסולה. השירות עולה לבד.
- **פרטיות**: ההודעות מהקבוצות, מפתחות הוואטסאפ ומפתחות ה-Firebase נמצאים עכשיו
  בשרת בענן. רק מי שמחזיק בקובץ `oracle-agent.key` יכול להתחבר אליו, אז שומרים
  עליו כמו על סיסמה.
- **עדכון קוד**: `npm run deploy`, ראו למעלה. הרצה חוזרת של `upload.ps1` נעצרת בכוונה, כי מפתחות
  הוואטסאפ בשרת חדשים מאלה שבמחשב.
