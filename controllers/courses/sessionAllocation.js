const mongoose = require("mongoose");
const SessionAllocation = require("../../models/Courses/SessionAllocationModel");
const CourseStructure = require("../../models/Courses/courseStructureModal");

// Far above any real course (the largest has a few hundred rows).
const MAX_ITEMS = 5000;
const MAX_HOURS = 24;

const phaseOf = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * The rows sent by the page, checked. Throws a message the user can read: a row
 * that cannot be stored is refused rather than dropped, or the page would say
 * "saved" for a setting that is not there on the next load.
 */
const readItems = (items) => {
  if (!Array.isArray(items) || items.length === 0) throw new Error("Set the session hours of at least one topic");
  if (items.length > MAX_ITEMS) throw new Error("Too many topics in one save");
  const byRow = new Map();
  for (const item of items) {
    const rowKey = String(item?.rowKey ?? "").trim();
    if (!mongoose.Types.ObjectId.isValid(rowKey)) throw new Error("A topic in the list is not valid. Reload the page and try again");
    const hoursPerSession = Math.round(Number(item?.hoursPerSession) * 100) / 100;
    if (!(hoursPerSession > 0) || hoursPerSession > MAX_HOURS) {
      throw new Error(`Hours per session must be more than 0 and at most ${MAX_HOURS}`);
    }
    if (!["weekday", "weekend"].includes(item?.dayType)) throw new Error("Session type must be Weekday or Weekend");
    byRow.set(rowKey, { rowKey, hoursPerSession, dayType: item.dayType });
  }
  return [...byRow.values()];
};

// The first phase owns what was saved before the course had phases, the same
// rule as its modules and its Program Calendar. The page says when it applies.
const findAllocation = async (courseId, phase, adoptLegacy) => {
  const own = await SessionAllocation.findOne({ courseId, phase }).lean();
  if (own || !phase || !adoptLegacy) return own;
  return SessionAllocation.findOne({ courseId, phase: "" }).lean();
};

exports.getSessionAllocation = async (req, res) => {
  try {
    const { courseId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(courseId)) {
      return res.status(400).json({ success: false, message: "Invalid courseId" });
    }
    const data = await findAllocation(courseId, phaseOf(req.query.phase), String(req.query.adoptLegacy || "") === "1");
    // Nothing saved yet is not an error.
    return res.status(200).json({ success: true, data: data || null });
  } catch (error) {
    console.error("Error fetching session allocation:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

exports.saveSessionAllocation = async (req, res) => {
  try {
    const { courseId, adoptLegacy } = req.body;
    if (!courseId || !mongoose.Types.ObjectId.isValid(courseId)) {
      return res.status(400).json({ success: false, message: "A valid courseId is required" });
    }
    let items;
    try {
      items = readItems(req.body.items);
    } catch (invalid) {
      return res.status(400).json({ success: false, message: invalid.message });
    }
    if (!(await CourseStructure.exists({ _id: courseId }))) {
      return res.status(404).json({ success: false, message: "Course not found" });
    }

    const phase = phaseOf(req.body.phase);
    const who = req.user?.email || "";
    const existing = await findAllocation(courseId, phase, adoptLegacy === true);
    // Upsert on the unique pair, so two people saving for the first time at
    // the same moment end up with one record, not an error.
    const data = existing
      ? await SessionAllocation.findOneAndUpdate(
          { _id: existing._id },
          { $set: { phase, items, updatedBy: who } },
          { new: true }
        ).lean()
      : await SessionAllocation.findOneAndUpdate(
          { courseId, phase },
          { $set: { items, updatedBy: who }, $setOnInsert: { createdBy: who } },
          { new: true, upsert: true }
        ).lean();

    return res.status(200).json({ success: true, message: "Session hours saved", data });
  } catch (error) {
    console.error("Error saving session allocation:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};
