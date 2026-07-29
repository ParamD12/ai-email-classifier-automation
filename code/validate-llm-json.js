// Node: Validate LLM JSON
// Purpose: parse Groq's text response and enforce our required schema.

const REQUIRED_FIELDS = [
    "category", "priority", "department", "summary",
    "customer_name", "company", "action_items",
    "draft_reply", "confidence_score"
];

const VALID_CATEGORIES = ["RFQ", "Order Status", "New Order", "Complaint", "Product Inquiry",
    "Pricing Request", "Sample Request", "Vendor Communication", "Shipment Issue",
    "Payment Issue", "General Inquiry", "Unknown"];
const VALID_PRIORITIES = ["High", "Medium", "Low"];
const VALID_DEPARTMENTS = ["Sales", "Production", "Finance", "Logistics",
    "Customer Support", "Procurement", "Management"];

const rawContent = $json.choices?.[0]?.message?.content ?? "";

let parsed;
try {
    parsed = JSON.parse(rawContent);
} catch (e) {
    return [{ json: { isValid: false, errorReason: "Invalid JSON: " + e.message, rawLlmResponse: rawContent } }];
}

// Check required fields exist
const missing = REQUIRED_FIELDS.filter(f => !(f in parsed));
if (missing.length > 0) {
    return [{ json: { isValid: false, errorReason: "Missing field(s): " + missing.join(", "), rawLlmResponse: rawContent } }];
}

// Check enum fields
if (!VALID_CATEGORIES.includes(parsed.category)) {
    return [{ json: { isValid: false, errorReason: "Invalid category: " + parsed.category, rawLlmResponse: rawContent } }];
}
if (!VALID_PRIORITIES.includes(parsed.priority)) {
    return [{ json: { isValid: false, errorReason: "Invalid priority: " + parsed.priority, rawLlmResponse: rawContent } }];
}
if (!VALID_DEPARTMENTS.includes(parsed.department)) {
    return [{ json: { isValid: false, errorReason: "Invalid department: " + parsed.department, rawLlmResponse: rawContent } }];
}
if (typeof parsed.confidence_score !== "number") {
    return [{ json: { isValid: false, errorReason: "confidence_score is not a number", rawLlmResponse: rawContent } }];
}
if (!Array.isArray(parsed.action_items)) {
    return [{ json: { isValid: false, errorReason: "action_items is not an array", rawLlmResponse: rawContent } }];
}

// All checks passed
return [{ json: { isValid: true, data: parsed } }];