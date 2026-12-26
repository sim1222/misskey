import example from './example.mjs';
import social from './social.mjs';
import account from './account.mjs';
import admin from './admin.mjs';
import queue from './queue.mjs';
import media from './media.mjs';
import queueBoard from './queue-board.mjs';
import remoteResolution from './remote-resolution.mjs';
import signup from './signup.mjs';
import signin from './signin.mjs';
import mailTransport from './mail-transport.mjs';
import legacyState from './legacy-state.mjs';
import uploadEnvelope from './upload-envelope.mjs';
import uploadLimits from './upload-limits.mjs';
import enforcement from './enforcement.mjs';
import deliveryOutcomes from './delivery-outcomes.mjs';
import federationIn from './federation-in.mjs';
import federationOut from './federation-out.mjs';
import linkText from './link-text.mjs';
import charts from './charts.mjs';

// Domains set up and run in this order (within each phase: normal, late, last).
export default [
	example,
	social,
	account,
	admin,
	queue,
	media,
	queueBoard,
	remoteResolution,
	signup,
	signin,
	mailTransport,
	legacyState,
	uploadEnvelope,
	uploadLimits,
	enforcement,
	deliveryOutcomes,
	federationIn,
	federationOut,
	linkText,
	charts,
];
