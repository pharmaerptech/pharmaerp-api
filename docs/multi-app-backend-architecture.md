# Multi-App Backend Architecture (`pharmaerp-api`)

> **Purpose of this document**: Architectural blueprint and implementation guide for `pharmaerp-api`. Any developer or AI assistant reading this should immediately understand how **one** Node.js + Express + MongoDB backend serves **five** separate frontend applications cleanly—with each app owning its own authentication/user type and following the repo's standard layered folder structure (`constants`, `controllers`, `dtos`, `models`, `repositories`, `routes`, `services`, `validations`), without duplicating core business logic or leaking internal ERP data.

---

## 1. Core Architectural Model: Modular Monolith + App Channels (BFF)

All client frontends live in separate frontend repositories/folders, while `pharmaerp-api` acts as a **single backend server** split internally into **two clear layers**:

1. **Core Domain Layer (`src/modules/`)** — _Shared Brain & Single Source of Truth_
   - Owns all core Mongoose schemas, repositories, atomic stock/ledger transactions, FEFO batch allocation, GST math, and invoicing rules.
   - Keeps existing ERP routes working unchanged for `pharmaerp-web` (`/api/v1/*`).
2. **App Channel / BFF Layer (`src/apps/`)** — _One Isolated Gateway & Auth Stack Per Frontend App_
   - Each app (`ecom`, `supplier`, `salesman`, `delivery`) owns its **own auth stack** (different user models, login flows, JWT secrets/scopes, and auth middlewares) and its **own app-facing routes, controllers, validations, and DTOs**.
   - **Never** duplicates core domain models or stock/accounting logic—always delegates core business operations to `src/modules/*/services/`.

```text
+-------------------+   +-------------------+   +-------------------+   +-------------------+   +-------------------+
|   ERP Web App     |   |  E-Commerce App   |   |  Supplier Portal  |   |   Salesman App    |   |   Delivery App    |
|  (pharmaerp-web)  |   |  (separate repo)  |   |  (separate repo)  |   |  (separate repo)  |   |  (separate repo)  |
+---------+---------+   +---------+---------+   +---------+---------+   +---------+---------+   +---------+---------+
          |                       |                       |                       |                       |
     /api/v1/*              /api/v1/ecom/*        /api/v1/supplier/*      /api/v1/salesman/*      /api/v1/delivery/*
          |                       |                       |                       |                       |
          v                       v                       v                       v                       v
+-------------------------------------------------------------------------------------------------------------------+
|                                        pharmaerp-api (Single Express Server)                                      |
|                                                                                                                   |
|  [App Auth Stack & Rate Limiters] -> [src/apps/{ecom, supplier, salesman, delivery}]                              |
|                                        (routes -> validations -> controllers -> services/repos -> dtos)           |
|                                                  |                                                                |
|                                                  v                                                                |
|                        [src/modules/*] (Shared Domain Services, Models & Repositories)                            |
|               catalog | sales | operations | parties | finance | organization | core | platform                   |
+-------------------------------------------------------------------------------------------------------------------+
                                                   |
                                                   v
                                        [Single MongoDB Database]
```

---

## 2. Standard Feature Folder Structure (Mandatory Pattern)

Every feature inside `src/apps/<app>/<feature>/` **must follow the exact same structured folder convention** already used in `src/modules/` (e.g., `src/modules/platform/auth/` and `src/modules/sales/credit-notes/`):

```text
src/apps/<app>/<feature>/
├── constants/          # <feature>.constant.js (enums, statuses, error codes)
├── controllers/        # <feature>.controller.js (HTTP req/res handling only)
├── dtos/               # <feature>.dto.js (whitelist response mappers for this app)
├── models/             # <feature>.model.js (ONLY if this feature owns an app-specific collection)
├── repositories/       # <feature>.repository.js (DB queries for app-owned models)
├── routes/             # <feature>.routes.js (Express router + app auth & Joi validate middleware)
├── services/           # <feature>.service.js (app orchestration, calls modules/*/services/)
└── validations/        # <feature>.validation.js (Joi schemas)
```

> **Note on `models/` and `repositories/` inside `src/apps/`**:
>
> - For **`auth/`** and **app-only features** (`ecom/cart`, `salesman/visits`, `delivery/trips`), `models/` and `repositories/` **are included** inside the app feature folder.
> - For **shared-domain views/actions** (`ecom/catalog`, `ecom/orders`, `supplier/purchase-orders`, `salesman/orders`), there is **no duplicate model**—`services/` calls `src/modules/*/services/` directly and formats the output through `dtos/`.

---

## 3. Shared vs. App-Specific Ownership Matrix

| Layer / File Type               |      Separate per App?      | Where It Lives                                                     | Rule & Reasoning                                                                                                                                                                                   |
| :------------------------------ | :-------------------------: | :----------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **App Auth Stack (`auth/`)**    |    **Yes (Full Stack)**     | `src/apps/<app>/auth/` + `src/middlewares/<app>Auth.middleware.js` | Each app has its own user type and login flow (`models`, `repositories`, `services`, `controllers`, `routes`, `validations`, `constants`), just like `platform/auth` is separate from `core/auth`. |
| **Routes & Joi Validations**    |           **Yes**           | `src/apps/<app>/<feature>/routes/` & `validations/`                | Each frontend has different payloads, URLs, and validation rules.                                                                                                                                  |
| **Controllers**                 |           **Yes**           | `src/apps/<app>/<feature>/controllers/`                            | Reads app-specific auth context (`req.customerId`, `req.supplierPartyId`, `req.salesmanId`, `req.riderId`) and returns app responses.                                                              |
| **Response DTOs / Mappers**     |           **Yes**           | `src/apps/<app>/<feature>/dtos/`                                   | Strictly whitelists safe fields per app (e.g., E-Com strips `purchaseRate`, `margin`, `vendorDetails`, internal remarks).                                                                          |
| **App Feature Folders**         |           **Yes**           | `src/apps/<app>/<feature>/`                                        | Each app organizes its own API features (e.g., `ecom/catalog`, `ecom/checkout`, `delivery/trips`) mounted under `/api/v1/<app>/*`.                                                                 |
| **Core Business Services**      |       **No (Shared)**       | `src/modules/<domain>/services/`                                   | FEFO batch picking, stock reservation/deduction, GST math, invoice creation, and ledger posting live **once**. Must accept plain JS objects (not `req`/`res`).                                     |
| **App Services & Repositories** | **Yes (Thin / App-Scoped)** | `src/apps/<app>/<feature>/services/` & `repositories/`             | App `services/` orchestrates app-owned models (`Cart`, `VisitLog`, `DeliveryTrip`, app users) and calls shared `src/modules/*/services/`.                                                          |
| **Core Domain Models**          |       **No (Shared)**       | `src/modules/<domain>/models/`                                     | `Product`, `Batch`, `Invoice`, `Order`, `Party`, `PurchaseOrder`, `Ledger` are **never duplicated**.                                                                                               |
| **App-Only Models**             |           **Yes**           | `src/apps/<app>/<feature>/models/`                                 | App users (`EcomCustomer`, `SupplierUser`, `SalesmanAuth`/profile, `DeliveryRider`) and app-only state (`Cart`, `VisitLog`, `DeliveryTrip`).                                                       |

### Quick Decision Rule for Any New File

1. **Is it an app user/login flow or an app-only collection?** _(E-Com customer login, supplier login, rider login, shopping cart, salesman GPS visit log, delivery trip)_
   - Put the **full stack (`constants`, `controllers`, `models`, `repositories`, `routes`, `services`, `validations`, `dtos`)** inside `src/apps/<app>/<feature>/`.
2. **Does more than 1 app share this core data or business rule?** _(Products, stock, batches, orders, invoices, payments, parties, ledgers)_
   - Keep the **Model, Repository, and Core Service** in `src/modules/<domain>/`.
   - Put **Route + Validation + Controller + Thin Service + DTO** in `src/apps/<app>/<feature>/`.

---

## 4. Detailed Folder Structure (`pharmaerp-api/src`)

```text
pharmaerp-api/src/
├── app.js                          # Express setup, helmet, CORS, requestLogger, error handlers
├── server.js                       # DB connect, HTTP server boot, cron startup
├── routes/
│   └── index.routes.js             # Mounts existing ERP modules + enabled src/apps/* channels
│
├── config/
│   ├── cors.js                     # Allow-listed origins across all web/mobile frontends
│   ├── database.js                 # Single MongoDB connection
│   ├── env.js                      # Env vars + JWT secrets + optional ENABLED_APPS toggle
│   └── logger.js                   # Winston logger
│
├── constants/
│   ├── app.constant.js             # API_PREFIX = "/api/v1", APP_SCOPES
│   └── channel.constant.js         # Order origin channels: ERP_POS | ECOM | SALESMAN
│
├── middlewares/
│   ├── auth.middleware.js          # Existing ERP staff auth (enforce appScope/aud = "erp")
│   ├── platformAuth.middleware.js  # Existing Platform admin auth (appScope = "platform")
│   ├── ecomAuth.middleware.js      # E-Commerce customer JWT guard (appScope = "ecom")
│   ├── supplierAuth.middleware.js  # Supplier portal JWT guard (appScope = "supplier", locks req.supplierPartyId)
│   ├── salesmanAuth.middleware.js  # Salesman app JWT guard (appScope = "salesman", locks req.salesmanId)
│   ├── deliveryAuth.middleware.js  # Delivery rider JWT guard (appScope = "delivery", locks req.riderId)
│   ├── rateLimiter.middleware.js   # Per-channel rate limiters (stricter on public E-Com)
│   └── ...                         # Shared context, permission, validation, upload, error middlewares
│
├── modules/                        # ★ CORE DOMAIN ENGINE (Existing 15 modules + shared business logic)
│   ├── core/                       # ERP Users, auth (modules/core/auth/), roles, workspace
│   ├── organization/               # Companies, branches/facilities, settings
│   ├── subscription/               # Plans & subscription guard
│   ├── platform/                   # Super-admin portal + platform/auth/
│   ├── catalog/                    # Products, salts, categories, batches, MRP/pricing
│   ├── parties/                    # Customers, suppliers, doctors, party ledgers
│   ├── sales/                      # Orders, invoices, returns, credit-notes
│   ├── operations/                 # Stock ledger, purchases, shifts, dispatch, POD
│   ├── finance/                    # Payments, cash/bank accounts, journal entries
│   └── ...                         # dashboard, doctor, inter-company, marketplace, reports, transfer-order
│
├── apps/                           # ★ APP CHANNELS (Each app has its own auth + structured feature folders)
│   │
│   ├── ecom/                       # Mounted at /api/v1/ecom/*
│   │   ├── ecom.routes.js          # Mounts auth, catalog, cart, checkout, orders
│   │   ├── auth/                   # Full standalone E-Com customer auth (OTP / password / addresses)
│   │   │   ├── constants/          # ecomAuth.constant.js
│   │   │   ├── controllers/        # ecomAuth.controller.js
│   │   │   ├── dtos/               # ecomUser.dto.js
│   │   │   ├── models/             # ecomCustomer.model.js, customerAddress.model.js
│   │   │   ├── repositories/       # ecomAuth.repository.js
│   │   │   ├── routes/             # ecomAuth.routes.js
│   │   │   ├── services/           # ecomAuth.service.js
│   │   │   └── validations/        # ecomAuth.validation.js
│   │   ├── catalog/                # Public browse/search (controllers, dtos, routes, services, validations)
│   │   ├── cart/                   # App-owned cart (controllers, models, repositories, routes, services, validations)
│   │   ├── checkout/               # Prescription upload + stock reserve + order create -> modules/sales & operations
│   │   └── orders/                 # Customer order tracking & return/cancel requests (dtos, routes, services, etc.)
│   │
│   ├── supplier/                   # Mounted at /api/v1/supplier/*
│   │   ├── supplier.routes.js      # Mounts auth, purchase-orders, invoices, catalog, ledger
│   │   ├── auth/                   # Full standalone Supplier auth (invite accept, login, party link)
│   │   │   ├── constants/          # supplierAuth.constant.js
│   │   │   ├── controllers/        # supplierAuth.controller.js
│   │   │   ├── dtos/               # supplierUser.dto.js
│   │   │   ├── models/             # supplierUser.model.js (linked to modules/parties Supplier)
│   │   │   ├── repositories/       # supplierAuth.repository.js
│   │   │   ├── routes/             # supplierAuth.routes.js
│   │   │   ├── services/           # supplierAuth.service.js
│   │   │   └── validations/        # supplierAuth.validation.js
│   │   ├── purchase-orders/        # View ERP POs, confirm/reject availability, send ASN
│   │   ├── invoices/               # Upload supplier bill/e-invoice -> ERP draft purchase
│   │   ├── catalog/                # Supplier item rates, schemes & availability feed
│   │   └── ledger/                 # Read-only payable statement & payment status
│   │
│   ├── salesman/                   # Mounted at /api/v1/salesman/*
│   │   ├── salesman.routes.js      # Mounts auth, sync, visits, orders, collections, targets
│   │   ├── auth/                   # Full standalone Salesman auth (mobile login, device bind, beat scope)
│   │   │   ├── constants/          # salesmanAuth.constant.js
│   │   │   ├── controllers/        # salesmanAuth.controller.js
│   │   │   ├── dtos/               # salesmanUser.dto.js
│   │   │   ├── models/             # salesmanUser.model.js (or salesmanDeviceSession.model.js)
│   │   │   ├── repositories/       # salesmanAuth.repository.js
│   │   │   ├── routes/             # salesmanAuth.routes.js
│   │   │   ├── services/           # salesmanAuth.service.js
│   │   │   └── validations/        # salesmanAuth.validation.js
│   │   ├── sync/                   # Bootstrap & delta sync (beats, parties, stock, rates)
│   │   ├── visits/                 # Geo check-in/out, shop visit logs (includes models/visitLog.model.js & repositories/)
│   │   ├── orders/                 # Book B2B order -> feeds ERP sales/dispatch queue
│   │   ├── collections/            # Payment collection receipt -> pending ERP verification
│   │   └── targets/                # Monthly targets & achievements
│   │
│   └── delivery/                   # Mounted at /api/v1/delivery/*
│       ├── delivery.routes.js      # Mounts auth, trips, pod, cod
│       ├── auth/                   # Full standalone Delivery Rider auth (OTP/password, vehicle, duty status)
│       │   ├── constants/          # deliveryAuth.constant.js
│       │   ├── controllers/        # deliveryAuth.controller.js
│       │   ├── dtos/               # deliveryRider.dto.js
│       │   ├── models/             # deliveryRider.model.js
│       │   ├── repositories/       # deliveryAuth.repository.js
│       │   ├── routes/             # deliveryAuth.routes.js
│       │   ├── services/           # deliveryAuth.service.js
│       │   └── validations/        # deliveryAuth.validation.js
│       ├── trips/                  # Assigned stops, pickup scan, status (includes models/deliveryTrip.model.js & repositories/)
│       ├── pod/                    # Proof of delivery (OTP verify, photo/signature upload)
│       └── cod/                    # Cash-on-delivery collected & branch cash settlement
│
├── shared/                         # ★ CROSS-APP INFRASTRUCTURE
│   ├── events/                     # In-process event bus (order.placed, delivery.completed, etc.)
│   ├── notifications/              # Push (FCM), WhatsApp, SMS, Email dispatchers
│   ├── storage/                    # File upload adapters (prescriptions, POD photos, supplier bills)
│   └── dtos/                       # Common pagination, cursor, and address formatters
│
├── jobs/                           # Cron jobs (reservation expiry, sync cleanup, reminders)
├── docs/                           # Architecture & planning docs
├── scripts/                        # DB maintenance & seed scripts
└── utils/                          # ApiError, ApiResponse, asyncHandler, jwt, etc.
```

> **Naming Note**: Inside `src/apps/<app>/`, name the root router `<app>.routes.js` (e.g., `ecom.routes.js`) so it stays clearly distinguished from core domain modules in `src/modules/`. Every feature inside `src/apps/<app>/` still follows the standard `<feature>.constant.js`, `<feature>.controller.js`, `<feature>.dto.js`, `<feature>.model.js`, `<feature>.repository.js`, `<feature>.routes.js`, `<feature>.service.js`, `<feature>.validation.js` naming pattern.

---

## 5. Per-App Authentication & User Isolation

Because each frontend has a completely different kind of user and login UX, **every app owns its own `auth/` module** rather than forcing all 5 apps into one `User` schema:

| Frontend App                  | Auth Folder                  | Identity Model                             | Login Flow Example                                  | Base URL Prefix      | Auth Middleware          | Mandatory JWT Claim (`appScope` / `aud`) |
| :---------------------------- | :--------------------------- | :----------------------------------------- | :-------------------------------------------------- | :------------------- | :----------------------- | :--------------------------------------- |
| **ERP Web** (`pharmaerp-web`) | `src/modules/core/auth/`     | `User` (staff/owner)                       | Email/password + workspace/branch context           | `/api/v1/*`          | `authMiddleware`         | `"erp"`                                  |
| **Platform Admin**            | `src/modules/platform/auth/` | `PlatformUser`                             | Admin email/password + platform role                | `/api/v1/platform/*` | `platformAuthMiddleware` | `"platform"`                             |
| **E-Commerce**                | `src/apps/ecom/auth/`        | `EcomCustomer`                             | Mobile OTP / email-password / guest-to-user merge   | `/api/v1/ecom/*`     | `ecomAuthMiddleware`     | `"ecom"`                                 |
| **Supplier Portal**           | `src/apps/supplier/auth/`    | `SupplierUser`                             | Invite link / GSTIN + password, linked to `partyId` | `/api/v1/supplier/*` | `supplierAuthMiddleware` | `"supplier"`                             |
| **Salesman App**              | `src/apps/salesman/auth/`    | `SalesmanUser` (or linked `User` + device) | Staff/mobile login + device bind + beat assignment  | `/api/v1/salesman/*` | `salesmanAuthMiddleware` | `"salesman"`                             |
| **Delivery App**              | `src/apps/delivery/auth/`    | `DeliveryRider`                            | Phone OTP / rider ID + duty status toggle           | `/api/v1/delivery/*` | `deliveryAuthMiddleware` | `"delivery"`                             |

### Non-Negotiable Security Rules

1. **Strict `appScope` / `aud` + Secret Verification**:
   - Every app's JWT signer embeds an explicit `appScope` (or `aud`) claim (`"erp" | "platform" | "ecom" | "supplier" | "salesman" | "delivery"`) and preferably uses app-specific JWT secrets or `jwt.verify(..., { audience })`.
   - Every auth middleware (including `src/middlewares/auth.middleware.js` for ERP) must reject tokens from any other app scope with `401`/`403`. A customer, supplier, salesman, or delivery token must **never** work on ERP routes.
2. **Zero Trust for Client IDs (IDOR Prevention)**:
   - Always derive `customerId`, `supplierPartyId`, `salesmanId`, or `riderId` from the verified token (`req.*`), never from `req.body`, `req.params`, or `req.query`.
3. **Mandatory DTO Whitelisting**:
   - Never return raw `.lean()` Mongoose documents from `src/apps/<app>/` endpoints. Always pass data through a `*.dto.js` mapper that explicitly selects allowed fields so cost prices, margins, vendor rates, and internal ERP notes never leak.
4. **Channel-Aware CORS & Rate Limiting**:
   - Configure `src/config/cors.js` to accept all approved frontend origins (`CORS_ORIGIN` comma-separated list).
   - Apply stricter rate limits in `src/middlewares/rateLimiter.middleware.js` on public/unauthenticated E-Commerce endpoints (OTP, login, catalog search).

---

## 6. How All 5 Apps Share Core Flows (Concrete Examples)

### Example A: Placing an Order from 3 Different Frontends

Whether an order comes from **ERP Counter**, **E-Commerce**, or **Salesman App**, it never duplicates `Invoice` or stock deduction logic:

1. **ERP POS** (`src/modules/sales/invoices/controllers/invoice.controller.js`)
   - Counter staff scans barcode, picks batch, collects cash/UPI.
   - Calls core `invoiceService` (`channel: "ERP_POS"`).
2. **E-Commerce Checkout** (`src/apps/ecom/checkout/controllers/checkout.controller.js`)
   - Customer submits cart + address + prescription.
   - `checkout.service.js` validates `Cart` (via `apps/ecom/cart/repositories/`), reserves stock via `modules/operations` stock service, and creates an order/invoice via `modules/sales` (`channel: "ECOM"`).
   - Emits `order.placed` via `src/shared/events/` → notifies ERP Store queue + sends confirmation via `src/shared/notifications/`.
3. **Salesman App** (`src/apps/salesman/orders/controllers/order.controller.js`)
   - Field rep books B2B retailer order against assigned beat/party.
   - Calls the same `modules/sales` order service (`channel: "SALESMAN"`, `salesmanId: req.salesmanId`), checking party credit limit in `modules/parties`.

### Example B: End-to-End Fulfillment & Delivery Loop

1. **E-Com / Salesman** places order → Stock is reserved in `modules/operations` and visible in **ERP Web**.
2. **ERP Store** packs the order (FEFO batch confirmation) and assigns a rider → creates/assigns a `DeliveryTrip` for `apps/delivery`.
3. **Delivery App** (`/api/v1/delivery/trips`, `/pod`, `/cod`) marks pickup, verifies customer OTP/photo POD, and records COD collected.
4. **Core Finance & Operations** (`modules/operations` + `modules/finance`) finalizes invoice delivery status and posts COD cash liability for branch cash handoff.

### Example C: Supplier Portal Loop

1. **ERP** raises a Purchase Order in `modules/operations`.
2. **Supplier Portal** (`/api/v1/supplier/purchase-orders`) views only POs matching `req.supplierPartyId`, confirms quantities, and uploads invoice/ASN (`/api/v1/supplier/invoices`).
3. **Core Operations** creates a **draft Purchase / GRN entry** for ERP staff to verify and receive into stock—the supplier never directly mutates live inventory.

---

## 7. Dependency & Import Boundaries

| Folder                      | Allowed to Import                                                                            | Forbidden to Import                                                                       |
| :-------------------------- | :------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| **`src/apps/<app>/`**       | `src/modules/*/services/`, `src/shared/`, `src/middlewares/`, `src/constants/`, `src/utils/` | Other apps (`apps/ecom` ↛ `apps/delivery`), or raw `modules/*/models/` inside controllers |
| **`src/modules/<domain>/`** | Other `src/modules/*/services/`, `src/shared/`, `src/utils/`                                 | Anything inside `src/apps/*`                                                              |
| **`src/shared/`**           | `src/config/`, `src/constants/`, `src/utils/`                                                | Anything inside `src/apps/*`                                                              |

### Core Service Refactoring Rule

Whenever an app in `src/apps/` needs logic that currently exists inside an ERP controller or service tied to `req`/`res`:

- Extract the pure business logic into `src/modules/<domain>/services/` taking plain JS arguments (e.g., `{ companyId, facilityId, items, channel }`).
- Have **both** the ERP controller and the `src/apps/<app>/` controller call that same service method.

---

## 8. Mounting & Future Scaling (`src/routes/index.routes.js`)

Existing ERP routes remain mounted at `/api/v1/*` so `pharmaerp-web` continues working with zero breaking changes. New app channels mount under their own prefixes:

```js
// Existing ERP & Platform modules stay untouched at /api/v1/*
// ...

// App Channels (can be gated by ENABLED_APPS env flag)
router.use(`${API_PREFIX}/ecom`, ecomRoutes);
router.use(`${API_PREFIX}/supplier`, supplierRoutes);
router.use(`${API_PREFIX}/salesman`, salesmanRoutes);
router.use(`${API_PREFIX}/delivery`, deliveryRoutes);
```

### Independent Scaling Without Splitting the Repo

Because every app channel is isolated under `src/apps/<app>/`, you run **one server** today, and if E-Commerce traffic spikes 100× later, you can run a separate Node deployment with an environment toggle (e.g., `ENABLED_APPS=ecom` vs `ENABLED_APPS=erp,supplier,salesman,delivery`) connected to the same MongoDB database—with zero code duplication.

---

## 9. Checklist for Adding a New App or Feature (For Future Chats)

When starting work on any new frontend app (`ecom`, `supplier`, `salesman`, `delivery`), follow these steps in order:

1. **Auth Stack & Scope**:
   - Add the app's `APP_SCOPE` in `src/constants/app.constant.js`.
   - Create `src/apps/<app>/auth/` with the full repo pattern (`constants/`, `controllers/`, `dtos/`, `models/`, `repositories/`, `routes/`, `services/`, `validations/`).
   - Create `src/middlewares/<app>Auth.middleware.js` verifying JWT signature + `appScope`/`aud` + active user status.
2. **Feature Folders**:
   - Inside `src/apps/<app>/`, create each feature folder using the standard layout (`constants/`, `controllers/`, `dtos/`, `routes/`, `services/`, `validations/`, plus `models/` and `repositories/` only for app-owned collections).
3. **Core Integration**:
   - Check `src/modules/` for existing models and services (`catalog`, `sales`, `operations`, `parties`, `finance`). Reuse them; never duplicate core models like `Product`, `Batch`, `Invoice`, `Order`, `Party`, or `Ledger`.
4. **DTO Check**:
   - Ensure every response goes through `dtos/` and never leaks ERP internal fields (`purchaseRate`, `margin`, `internalRemarks`, etc.).
5. **Mount & CORS**:
   - Wire `<app>.routes.js` in `src/routes/index.routes.js` under `${API_PREFIX}/<app>` and allow the frontend origin in `src/config/cors.js`.
