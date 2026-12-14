const User = require("../models/UserModel");
const config = require("config");
const JWT_TOKEN_KEY = config.get("JWT_TOKEN_KEY");
const jwt = require("jsonwebtoken");
const tokenModal = require("../models/tokenModal");

module.exports.userAuth = async (req, res, next) => {
  const bearerHeader = req.headers["authorization"];
  let token = "";
  
  if (bearerHeader) {
    const bearer = bearerHeader.split(" ");
    const bearerToken = bearer[1];
    token = bearerToken;
    req.token = bearerToken;
  }
  
  if (!token) {
    return res.status(401).json({ 
      message: [{ key: 'error', value: 'User is not logged in' }] 
    });
  }

  try {
    // First check if token exists in Token schema
    const tokenDoc = await tokenModal.findOne({ token: token });
    
    if (!tokenDoc) {
      res.clearCookie("token");
      return res.status(401).json({ 
        message: [{ key: 'error', value: 'Invalid or expired token' }] 
      });
    }

    // Verify JWT token
    jwt.verify(token, JWT_TOKEN_KEY, async (err, data) => {
      if (err) {
        console.log('JWT verification error:', err);
        // Remove invalid token from database
        await tokenModal.deleteOne({ token: token });
        res.clearCookie("token");
        return res.status(401).json({ 
          message: [{ key: 'error', value: 'Invalid token' }] 
        });
      } else {
        // Find user by ID from JWT payload
        const user = await User.findById(data.id);
        
        if (user) {
          req.user = user;
          next();
        } else {
          console.log("User not found in database");
          // Remove token for non-existent user
          await tokenModal.deleteOne({ token: token });
          res.clearCookie("token");
          return res.status(401).json({ 
            message: [{ key: 'error', value: 'User not found' }] 
          });
        }
      }
    });
    
  } catch (error) {
    console.error('Error in userAuth middleware:', error);
    return res.status(500).json({
      message: [{ key: 'error', value: 'Internal server error' }]
    });
  }
};

// Populates req.user WHEN a valid token is present, and simply continues when
// it isn't.
//
// `role` is populated (plain `userAuth` leaves it an ObjectId) because batch
// scoping has to tell a student from staff.
//
// The `/getAll/courses-data/*` reads used this alone and so answered anyone:
// a request with no token got the course with every enrolled user's full
// record (2026-12-14). They now pair it with `requireUser` below, so only a
// signed-in caller gets past; this half still identifies the viewer the way
// batch scoping needs (populated role).
module.exports.userAuthOptional = async (req, res, next) => {
  try {
    const bearerHeader = req.headers["authorization"];
    if (!bearerHeader) return next();

    const token = bearerHeader.split(" ")[1];
    if (!token) return next();

    const tokenDoc = await tokenModal.findOne({ token });
    if (!tokenDoc) return next();

    let payload;
    try {
      payload = jwt.verify(token, JWT_TOKEN_KEY);
    } catch {
      return next();
    }

    const user = await User.findById(payload.id).populate("role");
    if (user) {
      req.token = token;
      req.user = user;
    }
    return next();
  } catch (error) {
    // Identity is an optimisation here, never a gate — a lookup failure must
    // not take down a read that used to work without any auth at all.
    console.error("userAuthOptional: ignoring auth failure —", error.message);
    return next();
  }
};

// After `userAuthOptional`: refuses a caller it could not identify (no token,
// unknown or expired token, deleted user) with the same 401 `userAuth` sends,
// so the client's sign-in-again handling treats it the same way.
module.exports.requireUser = (req, res, next) => {
  if (req.user) return next();
  return res.status(401).json({
    message: [{ key: 'error', value: 'User is not logged in' }]
  });
};

// After `requireUser`: refuses a STUDENT caller (403). For reads that carry
// other users' records: the grading console's course read (every
// participant's answers) and the per-exercise participants read. Until
// 2026-12-14 a signed-in student could call them directly and get their
// classmates' answers; no student screen uses them. The roster (`?roster=1`
// on the catch-all courses-data route) makes the same check in the
// controller, because that route also serves the student's own course read.
module.exports.refuseStudents = async (req, res, next) => {
  try {
    // Required here rather than at the top: approvalWorkflow pulls in models
    // and mail, and this module is loaded by every route file.
    const { isStudentRequester } = require("../utils/approvalWorkflow");
    if (await isStudentRequester(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Not available to students"
      });
    }
    return next();
  } catch (error) {
    console.error("refuseStudents:", error.message);
    return res.status(500).json({
      message: [{ key: 'error', value: 'Internal server error' }]
    });
  }
};

// // Optional: Helper function to clean up expired tokens
// module.exports.cleanupExpiredTokens = async () => {
//   try {
//     const result = await Token.deleteMany({ 
//       createdAt: { $lt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } 
//     });
//     console.log(`Cleaned up ${result.deletedCount} expired tokens`);
//   } catch (error) {
//     console.error('Error cleaning up expired tokens:', error);
//   }
// };





//old COde


// const User = require("../models/UserModel");
// const config = require("config");
// const JWT_TOKEN_KEY= config.get("JWT_TOKEN_KEY");
// const jwt = require("jsonwebtoken");

// module.exports.userAuth= (req, res, next) => {
//   const bearerHeader = req.headers["authorization"];
//   console.log(bearerHeader);
  
//   let token = "";
//   if(bearerHeader){
//     const bearer = bearerHeader.split(" ");
//     const bearerToken = bearer[1];
//     token = bearerToken;
//     req.token = bearerToken;
//   }
  
//   if (!token) {
//     return res.status(500).json({ message: [{ key: 'error', value: 'User is not logged in' }] })
//   }

//   //FIXME: redirect to login page when status is failed
//   jwt.verify(token, JWT_TOKEN_KEY, async (err, data) => {
//     if (err) {
//       console.log(err)
//       res.clearCookie("token")
//       return res.status(500).json({ message: [{ key: 'error', value: 'User is not logged in' }] })
//     } else {
//       const user = await User.findById(data.id)
//       if (user){
//         req.user = user
//         next();
//       }
      
//       else {
//         console.log("error 2 at middleware")
//         res.clearCookie("token")
//         return res.status(500).json({ message: [{ key: 'error', value: 'User is not logged in' }] })
//       }
//     }
//   })
// }



