/**
 * Runs the notification channel suite against InMemoryNotificationChannel,
 * which keeps the suite itself covered by this package's own tests.
 */

import { InMemoryNotificationChannel } from 'agenda';
import { notificationChannelTestSuite } from '../src/index.js';

// ============================================================================
// InMemoryNotificationChannel Tests using Shared Suite
// ============================================================================

notificationChannelTestSuite({
	name: 'InMemoryNotificationChannel',
	createChannel: async () => {
		return new InMemoryNotificationChannel();
	},
	cleanupChannel: async channel => {
		if (channel.state !== 'disconnected') {
			await channel.disconnect();
		}
	},
	propagationDelay: 50 // In-memory is fast
});
