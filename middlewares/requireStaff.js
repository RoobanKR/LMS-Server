// Place AFTER userAuth. Marks, exercises, questions and a student's resume are
// staff matters: until 30 Dec 2026 these routes only asked for a login, so a
// student calling them directly could change a mark. Same rule as Manage
// Users (utils/staffAccess.js): any role that is not a student.
const { isStaffUser } = require("../utils/staffAccess");

module.exports.requireStaff = async (req, res, next) => {
  if (await isStaffUser(req.user)) return next();
  return res.status(403).json({
    success: false,
    message: [{ key: "error", value: "Only staff can do this" }],
  });
};
