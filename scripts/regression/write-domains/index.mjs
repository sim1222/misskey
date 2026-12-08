import example from './example.mjs';
import social from './social.mjs';
import account from './account.mjs';
import admin from './admin.mjs';

// Domains set up and run in this order (within each phase: normal, late, last).
export default [example, social, account, admin];
