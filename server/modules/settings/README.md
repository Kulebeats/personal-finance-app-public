# Settings Module

User profile, preferences, security, and account management.

## Endpoints

### Profile

| Method | Path     | Description      |
| ------ | -------- | ---------------- |
| GET    | /profile | Get user profile |
| PUT    | /profile | Update profile   |

### Security

| Method | Path                 | Description     |
| ------ | -------------------- | --------------- |
| PUT    | /password            | Change password |
| GET    | /sessions            | List sessions   |
| DELETE | /sessions/:id        | Revoke session  |
| POST   | /sessions/revoke-all | Revoke all      |

### Account

| Method | Path            | Description    |
| ------ | --------------- | -------------- |
| POST   | /account/delete | Delete account |
| POST   | /privacy/export | Queue a personal-data export (needs step-up); `202` with a `queued` item, a worker builds it |
| GET    | /privacy/exports | List own personal exports (`queued`, `running`, `ready`, `failed`, `expired`, `revoked`) |
| GET    | /privacy/exports/:id/download | Download own ready export (expires 7 days after it is published); `409 EXPORT_NOT_READY` while queued or running |

### Notifications

| Method | Path           | Description  |
| ------ | -------------- | ------------ |
| GET    | /notifications | Get prefs    |
| PUT    | /notifications | Update prefs |

### Preferences (Household)

| Method | Path         | Auth      |
| ------ | ------------ | --------- |
| GET    | /preferences | household |
| PUT    | /preferences | household |

## Usage

```typescript
import { settingsRoutes } from "./modules/settings";
app.use("/api/settings", settingsRoutes);
```
