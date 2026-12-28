const mongoose = require("mongoose");

/**
 * Session hours of a course's structure (Course Structure › Allocate session
 * hours): for each topic row, how long one session is and whether it runs on
 * weekdays or weekends.
 *
 * ONLY those two choices are stored. Course hours stay in the pedagogy view and
 * the teaching days are worked out from both on the page, so a change to the
 * hours can never leave a stale number of days here.
 */
const AllocationItemSchema = new mongoose.Schema(
  {
    // The row's own id: its sub topic, else topic, sub module or module.
    rowKey: { type: String, required: true },
    hoursPerSession: { type: Number, required: true },
    dayType: { type: String, enum: ["weekday", "weekend"], default: "weekday" },
  },
  { _id: false }
);

const SessionAllocationSchema = new mongoose.Schema(
  {
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course-Structure", required: true },
    // By name, as everywhere: phase _ids are not stable. "" = a course without phases.
    phase: { type: String, default: "", trim: true },
    items: { type: [AllocationItemSchema], default: [] },
    createdBy: { type: String, default: "" },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true }
);

SessionAllocationSchema.index({ courseId: 1, phase: 1 }, { unique: true });

module.exports = mongoose.model("Session-Allocation", SessionAllocationSchema);
