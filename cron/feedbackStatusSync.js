const cron = require('node-cron');
const Feedback = require('../models/FeedbackModal');
const { notifyDueFeedbacks, scheduleUpcomingFeedbackStarts } = require('../utils/feedbackStudentNotify');

/**
 * Cron job to automatically sync feedback status based on dates
 * Runs every minute to ensure timely updates
 */
const syncFeedbackStatus = async () => {
    try {
        
        const result = await Feedback.syncAllStatuses();

        // A form whose start date/time has just arrived is now open: tell
        // its batch (once — see utils/feedbackStudentNotify.js).
        try {
            result.notifiedCount = await notifyDueFeedbacks();
        } catch (err) {
            console.error('❌ Error sending feedback notifications:', err);
        }

        // Forms starting before the next tick open on the dot, by timer.
        try {
            result.timersSet = await scheduleUpcomingFeedbackStarts();
        } catch (err) {
            console.error('❌ Error setting feedback start timers:', err);
        }

        return result;
    } catch (error) {
        console.error('❌ Error syncing feedback status:', error);
        throw error;
    }
};

// Schedule the cron job to run every minute
// You can adjust the schedule as needed
const startStatusSyncCron = () => {
    // Run every minute
    cron.schedule('* * * * *', async () => {
        try {
            await syncFeedbackStatus();
        } catch (error) {
            console.error('Cron job error:', error);
        }
    });
    
};

// For immediate execution (useful for testing or one-time sync)
const runStatusSyncOnce = async () => {
    return await syncFeedbackStatus();
};

module.exports = {
    syncFeedbackStatus,
    startStatusSyncCron,
    runStatusSyncOnce
};