const express = require('express')
const router = express.Router()

const {
  Addusers,
  UserSignIn,
  getUserAccess,
  getUserAccessById,
  UserVerify,
  verifyToken,
  UpdateUser,
  UpdateMyProfile,
  SetFirstPassword,
  GetMyCodingPlatforms,
  SetMyCodingPlatform,
  DeleteUser,
  UserLogout,
  RefreshToken,
  UserLogoutAll,
  getAllTokens,
  toggleUserStatus,
  bulkToggleUserStatus,
  bulkAddServiceToUsers,
  bulkUploadUsers,
  UpdateUserWithPermission,
  GetMyPermission,
  GetUserPermission,
  bulkUpdatePermissions,
  bulkSendCredentials,


} = require('../controllers/userAuth.js')

const { sendOtp, verifyOtp, resetPassword } = require('../controllers/passwordReset.js')
const { userAuth } = require('../middlewares/userAuth.js')
const { userRole } = require('../middlewares/userRole.js')


router.post('/add/users',userAuth, Addusers)
router.post('/user/login', UserSignIn)
// Forgot password: mail a code, check it, save the new password (no sign-in).
router.post('/user/forgot-password/send-otp', sendOtp)
router.post('/user/forgot-password/verify-otp', verifyOtp)
router.post('/user/forgot-password/reset', resetPassword)
// router.get('/user/token', getAllTokens)

router.get('/getAll/userAccess/:instutionId',userAuth, getUserAccess);
router.post('/user/verify-token', verifyToken, (req, res) => {
  res.status(200).json({ valid: true, user: req.user });
});

// A fresh login token while the app is open (see RefreshToken).
router.post('/user/refresh-token', userAuth, RefreshToken);
router.post('/logout',userAuth, UserLogout);
router.post('/logout-all',userAuth, UserLogoutAll);
router.get('/getById/userAccess/:id',userAuth, getUserAccessById);
router.get('/user/Verify', userAuth, UserVerify) // for testing only

router.put('/update/users/:userId',userAuth, UpdateUser);
// Self-service: photo + password for the CALLER only. Takes no :userId —
// see UpdateMyProfile for why that separation matters.
router.put('/user/me/profile', userAuth, UpdateMyProfile);
// First login: the student sets their own password (only while mustSetPassword).
router.put('/user/me/first-password', userAuth, SetFirstPassword);
// Coding Analytics: the caller's own platform handles.
router.get('/user/coding-platforms', userAuth, GetMyCodingPlatforms);
router.put('/user/coding-platforms', userAuth, SetMyCodingPlatform);
router.delete('/delete/users/:userId',userAuth, DeleteUser)


router.put("/user/status/:userId",userAuth,  toggleUserStatus);

router.put("/user/bulk-status",userAuth,  bulkToggleUserStatus);
// Send Credentials (User Management bulk bar): a new temporary password per
// user, mailed with their login email; they set their own at next sign-in.
router.post("/user/bulk-send-credentials", userAuth, bulkSendCredentials);

// Reassign Users: ADD one service to many users (keeps their existing services)
router.put("/user/bulk-add-service",userAuth,  bulkAddServiceToUsers);


router.post('/user/bulk-upload-users',userAuth, bulkUploadUsers)


router.put("/user-permission/update/:userId",userAuth, UpdateUserWithPermission);
router.put("/user-permission/bulk-update",userAuth, bulkUpdatePermissions);

router.get("/my-permission",userAuth, GetMyPermission);

router.get("/user/get-permission/:userId", userAuth, GetUserPermission);



module.exports = router
