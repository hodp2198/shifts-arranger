# גיבוי חינמי ובדיקת יומן Google — הוראות צעד אחר צעד

שני הנהלים חינמיים: בלי תוכנית Blaze, בלי חשבונות חדשים ובלי שינוי באפליקציה.
את שניהם מריצים **אתם**, בחלון PowerShell שלכם, מתוך תיקיית הפרויקט.

**כללי זהב:**
- אסימון גישה (token) מדביקים רק בחלון PowerShell — **לעולם לא בשיחה, בקובץ או בצילום מסך**.
- אסימון תקף לשעה אחת. בסיום — מבטלים את הגישה (צעד אחרון בכל נוהל).
- קובץ גיבוי מכיל שמות עובדים וכתובות דוא"ל. הכלי מסרב לשמור אותו בתוך תיקיית הפרויקט,
  ולכן הוא לא יכול להגיע ל־Git או לאתר.

---

## חלק א׳ — גיבוי של כל נתוני Firestore (קריאה בלבד)

### 1. הפקת אסימון גישה (דקה אחת)
1. פתחו את https://developers.google.com/oauthplayground
2. בצד שמאל, בתיבה **Input your own scopes**, הדביקו:
   `https://www.googleapis.com/auth/datastore`
3. לחצו **Authorize APIs** ← בחרו את חשבון Google **שהוא הבעלים של פרויקט Firebase** ← אשרו.
4. לחצו **Exchange authorization code for tokens**.
5. העתיקו את הערך שבשדה **Access token**.

### 2. הרצת הגיבוי
פתחו PowerShell בתיקיית הפרויקט והריצו, שורה אחר שורה:

```powershell
$env:FIRESTORE_TOKEN = "הדביקו-כאן-את-האסימון"
```

```powershell
New-Item -ItemType Directory -Force "$HOME\Documents\ShiftArrangerBackups"
```

```powershell
node scripts/firestore-backup.js backup --out "$HOME\Documents\ShiftArrangerBackups\backup-2026-12-03.json" --base production --i-understand-production
```

התוצאה הצפויה: `backup: N documents ...` ושורת ספירה לפי אוסף (allowedUsers, users וכו').

### 3. בדיקה שהגיבוי שלם (קריאה בלבד)
```powershell
node scripts/firestore-backup.js verify --file "$HOME\Documents\ShiftArrangerBackups\backup-2026-12-03.json" --base production --i-understand-production
```
התוצאה הצפויה: `IDENTICAL`. (אם מישהו עבד באפליקציה בזמן הגיבוי — יופיע הבדל; פשוט חזרו על הגיבוי לקובץ חדש.)

### 4. סיום
```powershell
Remove-Item Env:FIRESTORE_TOKEN
```
- בטלו את הגישה: https://myaccount.google.com/permissions ← **Google OAuth 2.0 Playground** ← הסרת גישה.
- מומלץ: להצפין את הקובץ (למשל 7-Zip ← Add to archive ← סיסמה, AES-256) ולמחוק את המקור.
- שמרו את הגיבוי לפחות 30 יום אחרי הפריסה.

### 5. שחזור — רק בחירום, ורק אחרי התייעצות
1. הפיקו אסימון חדש (שלב 1) והגדירו `$env:FIRESTORE_TOKEN`.
2. בדקו מה חסר (קריאה בלבד): פקודת `verify` משלב 3. היא מפרטת מסמכים חסרים / שונים.
3. הרצת ניסיון — לא כותבת כלום:
   ```powershell
   node scripts/firestore-backup.js restore --file "<הקובץ>" --mode missing --dry-run --base production --i-understand-production
   ```
4. שחזור מסמכים שנמחקו בלבד (**לעולם לא דורס** מסמך קיים):
   ```powershell
   node scripts/firestore-backup.js restore --file "<הקובץ>" --mode missing --base production --i-understand-production
   ```
5. הריצו שוב `verify`. מסמכים שעדיין "שונים" הם מסמכים שהשתנו אחרי הגיבוי — אל תדרסו אותם בלי לבדוק.
   דריסה מלאה (`--mode overwrite`) דורשת גם `--confirm-overwrite`, ומחזירה בדיוק את מצב הגיבוי.

**תקלות אפשריות:**
- `401` — האסימון פג (שעה) או הועתק חלקית. הפיקו חדש.
- `403 PERMISSION_DENIED` — החשבון שבחרתם אינו בעלים של הפרויקט. בחרו את חשבון הבעלים.
- `403` עם "has not been used in project" או "USER_PROJECT_DENIED" — עצרו ושלחו לי את השורה (בלי האסימון).

---

## חלק ב׳ — בדיקת יומן Google ביומן בדיקה נפרד

הבדיקה מריצה את קוד הסנכרון האמיתי של האפליקציה מול Google Calendar האמיתי, עם עובדים מומצאים,
**רק ביומן בדיקה חדש וריק** בחשבון שלכם. Firebase, האתר ונתוני העובדים לא נוגעים בכלל.
הכלי חוסם כל פנייה ליומן אחר, מסרב ליומן הראשי ולכתובת אישית, ומסרב אם יומן הבדיקה אינו ריק.

### 1. יצירת יומן בדיקה (פעם אחת)
1. פתחו את https://calendar.google.com ← גלגל השיניים ← **Settings**.
2. בצד שמאל: **Add calendar** ← **Create new calendar** ← שם: `Shift Arranger Test` ← **Create calendar**.
3. בצד שמאל, תחת **Settings for my calendars**, בחרו `Shift Arranger Test` ←
   גללו ל־**Integrate calendar** ← העתיקו את **Calendar ID** (מסתיים ב־`@group.calendar.google.com`).

### 2. הפקת אסימון ליומן
כמו בחלק א׳ שלב 1, אבל עם ה־scope:
`https://www.googleapis.com/auth/calendar.events`
(ובחרו את החשבון שבו יצרתם את יומן הבדיקה.)

### 3. הרצה
```powershell
$env:GOOGLE_CALENDAR_TOKEN = "הדביקו-כאן-את-האסימון"
```

```powershell
$env:TEST_CALENDAR_ID = "הדביקו-כאן-את-Calendar-ID"
```

בדיקה מקדימה (קריאה בלבד — האסימון עובד והיומן ריק):
```powershell
node scripts/calendar-live-test.js --check
```
צפוי: `Pre-flight OK: token works, test calendar is empty.`

הבדיקה עצמה (כדקה):
```powershell
node scripts/calendar-live-test.js
```
צפוי: `Live calendar test: 9 passed, 0 failed ... blocked: 0`.
הבדיקה מנקה את האירועים שיצרה בסוף.

### 4. סיום
```powershell
Remove-Item Env:GOOGLE_CALENDAR_TOKEN, Env:TEST_CALENDAR_ID
```
- מחקו את יומן הבדיקה: Settings ← `Shift Arranger Test` ← **Remove calendar** ← **Delete**.
- בטלו את גישת **Google OAuth 2.0 Playground** ב־https://myaccount.google.com/permissions

**מה נבדק:** יצירת משמרות, אין כפילויות בסנכרון חוזר, עדכון אחרי שינוי (תפקיד שהשתנה, משמרת שבוטלה, משמרת חדשה),
קישור ישן לא משנה כלום, עובד שהוצא מהסידור — משמרותיו הקודמות נמחקות, אסימון שגוי לא מוצג כהצלחה,
ואירוע אישי ביומן לא נפגע.
**מה לא נבדק כאן:** חלון ההתחברות של Google בדף העובד (לא השתנה מאז הגרסה הנוכחית באתר) — נבדק בבדיקת העשן אחרי הפריסה.

**אם מופיע `STOPPED`:** קראו את ההודעה — היא אומרת מה לתקן (אסימון, מזהה יומן, יומן לא ריק).
`SAFETY STOP` פירושו שהכלי חסם פנייה מחוץ ליומן הבדיקה ועצר — שלחו לי את הפלט (בלי האסימון).
