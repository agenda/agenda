# @agendajs/testing

Conformance test suites for [Agenda](https://github.com/agenda/agenda) backends, notification channels and job loggers. The official MongoDB, PostgreSQL and Redis backends run these suites.

The suites are written for [vitest](https://vitest.dev).

```bash
npm install --save-dev @agendajs/testing vitest
```

Release versions match `agenda`. Install the version that matches the `agenda` version your backend supports.

## Usage

```typescript
import { fullAgendaTestSuite } from '@agendajs/testing';
import { MyBackend } from '../src/index.js';

fullAgendaTestSuite({
  name: 'MyBackend',
  createBackend: async () => {
    const backend = new MyBackend();
    await backend.connect();
    return backend;
  },
  cleanupBackend: async backend => {
    await backend.disconnect();
  },
  clearJobs: async backend => {
    // delete every job from storage
  }
});
```

Exports:

- `fullAgendaTestSuite` runs all backend suites below with one configuration.
- `repositoryTestSuite`, `agendaTestSuite`, `jobProcessorTestSuite`, `retryTestSuite`, `backoffTestSuite`, `debounceTestSuite` and `removeOnCompleteTestSuite` are the individual suites.
- `notificationChannelTestSuite` tests a `NotificationChannel` implementation.
- `jobLoggerTestSuite` tests a `JobLogger` implementation.
- `delay`, `waitForEvent`, `waitForEvents` and `runJobAndWait` are helpers for your own tests.

See [Testing Your Backend](https://github.com/agenda/agenda/blob/main/docs/custom-database-driver.md#testing-your-backend) for all options, including fork mode.
