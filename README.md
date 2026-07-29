# AI Customer Email Classifier & Task Generator

An n8n workflow that reads incoming customer emails, uses an LLM (Groq) to understand intent, and turns each email into a structured business task — category, priority, responsible department, summary, action items, and a draft reply — logged to Google Sheets and flagged to an internal reviewer by email.

Built as a low-code, production-style automation demo for the manufacturing/jewellery space, showcasing how AI can be layered onto everyday Google Workspace tools without any paid infrastructure.

---

## The Problem

A jewellery manufacturer receives hundreds of customer emails a day — RFQs, order updates, shipment delays, complaints, product inquiries, pricing requests, sample requests, vendor communication. Today, someone has to manually read each one, figure out what's being asked, decide how urgent it is, forward it to the right team, and write follow-up tasks. That's slow and inconsistent.

## The Solution

An AI-powered email operations assistant that automates the *first pass* of triage:

```
Incoming email (Gmail)
        ↓
AI understands intent (Groq LLM)
        ↓
Categorizes email
        ↓
Assigns priority
        ↓
Summarizes
        ↓
Extracts action items
        ↓
Suggests a draft reply
        ↓
Stores everything in Google Sheets
        ↓
Notifies an internal reviewer
        ↓
Human reviews and sends the real reply
```

**Nothing is ever sent to the customer automatically.** The AI prepares the analysis and a draft reply; a human always reviews before anything goes out. This is a deliberate design choice, not a limitation — see [Human-in-the-Loop](#human-in-the-loop) below.

---

## Example

**Incoming email:**
> "We need quotation for 500 pieces of 18K yellow gold diamond earrings before Friday."

**AI output:**
```json
{
  "category": "RFQ",
  "priority": "High",
  "department": "Sales",
  "summary": "Customer requested a quotation for 500 units of 18K gold diamond earrings, needed before Friday.",
  "customer_name": "Jane Doe",
  "company": "ABC Jewelers",
  "action_items": [
    "Prepare quotation for 500 units",
    "Confirm delivery timeline against Friday deadline"
  ],
  "draft_reply": "Thank you for your RFQ. We're preparing a quotation for 500 units and will confirm pricing and lead time shortly.",
  "confidence_score": 92
}
```

This gets written to `Main Log` in Google Sheets and a notification email is sent internally with all of the above.

---

## Architecture

```mermaid
flowchart TD
    A[Gmail Trigger] --> B[Extract Email Fields]
    B --> C[Lookup Existing MessageID]
    C --> D{IF Is Duplicate}
    D -->|True| E[Duplicate Found] --> F[Stop and Error]
    D -->|False| G[Build Groq Prompt]
    G --> H[Call Groq API]
    H --> I[Validate LLM JSON]
    I --> J{IF Valid JSON}
    J -->|True| K[Append Main Log]
    J -->|False| L[Append Error Log]
    K --> M[Send Team Notification]
    K --> N[Append row in sheet]
    L --> N
    M --> O[Workflow Completion]
    N --> O
```

| Stage | What happens |
|---|---|
| **Trigger** | Gmail Trigger polls the inbox every minute for unread mail |
| **Normalize** | Subject/From/body/message ID are flattened into simple fields |
| **Dedup** | A Google Sheets lookup checks if this message ID was already processed; duplicates stop the run |
| **Classify** | The email is sent to Groq's `openai/gpt-oss-120b` model with a strict system prompt that forces JSON-only output |
| **Validate** | A Code node parses and schema-checks the LLM's JSON — required fields, valid enums, correct types |
| **Log & Notify** | Valid results go to `Main Log` and trigger an internal notification email; invalid/failed results go to `Errors` |
| **Audit** | Every processed (non-duplicate) email adds a row to `Execution Log` |

---

## Tech Stack

| Layer | Choice | Why |
|---|---|---|
| Automation | **n8n** (Community Edition) | Free, low-code, visual, self-hostable |
| LLM | **Groq API** — `openai/gpt-oss-120b` | Free tier, OpenAI-compatible endpoint, fast inference, JSON mode support |
| Email | **Gmail** | Free, OAuth2, native n8n trigger + send nodes |
| Storage / Logging | **Google Sheets** | Free, no database to stand up, human-readable, easy to review at a glance |

No custom backend. No paid infrastructure.

---

## Categories, Priorities & Departments

**Category** (one of): `RFQ`, `Order Status`, `New Order`, `Complaint`, `Product Inquiry`, `Pricing Request`, `Sample Request`, `Vendor Communication`, `Shipment Issue`, `Payment Issue`, `General Inquiry`, `Unknown`

**Priority** (one of): `High`, `Medium`, `Low`

**Department** (one of): `Sales`, `Production`, `Finance`, `Logistics`, `Customer Support`, `Procurement`, `Management`

These enums are enforced both in the LLM's system prompt *and* re-validated in code afterward — a value the model isn't allowed to invent still can't leak downstream even if it tries.

---

## Human-in-the-Loop

The workflow **stops after generating recommendations**. It never emails a customer directly. Every classified email:
1. Lands in `Main Log` with status `Pending Review`.
2. Triggers an internal notification with the AI's summary, priority, department, action items, and draft reply.
3. Waits for a human to read it, adjust the draft if needed, and send the actual reply themselves.

This keeps a person accountable for every customer-facing communication while removing the manual reading/triage/routing effort.

---

## Manual Setup Checklist

Nothing in this workflow works out of the box — the following must be configured before import:

- [ ] **Gmail OAuth2 credential** in n8n, connected to the inbox you want monitored
- [ ] **Groq API key** — free at [console.groq.com](https://console.groq.com) — stored as an n8n **HTTP Header Auth** credential (`Authorization: Bearer <key>`)
- [ ] **Google Sheets OAuth2 credential** in n8n
- [ ] A Google Sheet named (or renamed to) **`Customer Email Automation Log`** with three tabs:
  - `Main Log` — columns: `timestamp, message_id, from_name, from_email, subject, category, priority, department, summary, customer_name, company, action_items, draft_reply, confidence_score, status`
  - `Errors` — columns: `timestamp, message_id, subject, raw_llm_response, error_reason, retry_count`
  - `Execution Log` — columns: `timestamp, message_id, status, duration_ms, notes`
- [ ] Update the notification recipient in the **`Send Team Notification`** node (currently hardcoded — see [Known Limitations](#known-limitations))
- [ ] Import `workflow/AI Customer Email Classifier.json` into n8n and re-attach the three credentials above (they're referenced by ID and won't resolve automatically on a new instance)
- [ ] Set the workflow to **Active** once credentials are verified

---


## Future Enhancements

- Slack notifications alongside/instead of email
- Department-based routing restored (dictionary of team inboxes)
- Full execution-log population for real latency/success metrics
- A lightweight "Reviewed" status update mechanism (e.g., a button/webhook a reviewer hits after sending the real reply)
- Attachment parsing (e.g., PO documents, spec sheets attached to RFQs)
- Confidence-score-based auto-routing (e.g., anything under 70% confidence gets an extra "Needs Human Review" flag)

