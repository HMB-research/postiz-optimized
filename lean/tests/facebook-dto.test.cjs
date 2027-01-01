require('reflect-metadata');
const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
const {
  FacebookDto,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/dtos/posts/providers-settings/facebook.dto');

async function invalidFields(input) {
  const errors = await validate(plainToInstance(FacebookDto, input));
  return errors.map((error) => error.property).sort();
}

const validEvent = {
  post_type: 'event',
  event_name: 'Community Meetup',
  event_start: '2027-06-15T18:00',
  event_end: '2027-06-15T20:00',
  event_location: 'Town Hall, Room 2',
  event_timezone: 'Europe/Tallinn',
};

describe('FacebookDto', () => {
  describe('non-event post types remain unaffected', () => {
    it('allows omitted post_type with no event fields', async () => {
      assert.deepEqual(await invalidFields({}), []);
    });

    it('allows regular post without event fields', async () => {
      assert.deepEqual(
        await invalidFields({
          post_type: 'post',
          url: 'https://example.com',
          title: 'Launch video',
          made_with_ai: false,
        }),
        [],
      );
    });

    it('allows story without event fields', async () => {
      assert.deepEqual(
        await invalidFields({
          post_type: 'story',
          made_with_ai: true,
        }),
        [],
      );
    });

    it('ignores invalid event fields when post_type is not event', async () => {
      assert.deepEqual(
        await invalidFields({
          post_type: 'post',
          event_name: '',
          event_start: 'not-a-date',
          event_end: '2027-02-29T10:00',
          event_location: '   ',
          event_ticket_url: 'http://insecure.example.com',
          event_timezone: 'Mars/Olympus',
        }),
        [],
      );
    });

    it('rejects unknown post_type values', async () => {
      const errors = await invalidFields({ post_type: 'reel' });
      assert.ok(errors.includes('post_type'));
    });
  });

  describe('event post_type', () => {
    it('accepts a valid in-person event without ticket URL', async () => {
      assert.deepEqual(await invalidFields(validEvent), []);
    });

    it('accepts an empty string ticket URL', async () => {
      assert.deepEqual(
        await invalidFields({ ...validEvent, event_ticket_url: '' }),
        [],
      );
    });

    it('accepts a valid HTTPS ticket URL', async () => {
      assert.deepEqual(
        await invalidFields({
          ...validEvent,
          event_ticket_url: 'https://tickets.example.com/events/42?ref=fb',
        }),
        [],
      );
    });

    it('accepts a real leap-year date', async () => {
      assert.deepEqual(
        await invalidFields({
          ...validEvent,
          event_start: '2028-02-29T09:00',
          event_end: '2028-02-29T10:30',
        }),
        [],
      );
    });

    it('accepts UTC as event_timezone', async () => {
      assert.deepEqual(
        await invalidFields({ ...validEvent, event_timezone: 'UTC' }),
        [],
      );
    });

    it('requires event_name, event_start, event_end, event_location, and event_timezone', async () => {
      const errors = await invalidFields({ post_type: 'event' });

      assert.deepEqual(errors, [
        'event_end',
        'event_location',
        'event_name',
        'event_start',
        'event_timezone',
      ]);
    });

    it('rejects whitespace-only event_name and event_location', async () => {
      const errors = await invalidFields({
        ...validEvent,
        event_name: '   ',
        event_location: '\t\n',
      });

      assert.deepEqual(errors, ['event_location', 'event_name']);
    });

    it('rejects non-real dates and malformed local datetimes', async () => {
      for (const bad of [
        '2027-02-29T10:00',
        '2027-04-31T10:00',
        '2027-13-01T10:00',
        '2027-06-15T24:00',
        '2027-06-15T10:60',
        '2027-06-15T10:00:00',
        '2027-06-15T10:00Z',
        '2027-06-15 10:00',
        '2027-6-15T10:00',
        '0000-01-01T00:00',
      ]) {
        const startErrors = await invalidFields({
          ...validEvent,
          event_start: bad,
        });
        assert.ok(startErrors.includes('event_start'));

        const endErrors = await invalidFields({
          ...validEvent,
          event_end: bad,
        });
        assert.ok(endErrors.includes('event_end'));
      }
    });

    it('rejects event_end equal to or before event_start', async () => {
      const equalErrors = await invalidFields({
        ...validEvent,
        event_start: '2027-06-15T18:00',
        event_end: '2027-06-15T18:00',
      });
      assert.ok(equalErrors.includes('event_end'));

      const earlierErrors = await invalidFields({
        ...validEvent,
        event_start: '2027-06-15T18:00',
        event_end: '2027-06-15T17:59',
      });
      assert.ok(earlierErrors.includes('event_end'));
    });

    it('does not add an end-after-start error when event_start is invalid', async () => {
      const errors = await invalidFields({
        ...validEvent,
        event_start: '2027-02-29T10:00',
        event_end: '2027-02-28T10:00',
      });
      assert.deepEqual(errors, ['event_start']);
    });

    it('rejects non-HTTPS or invalid event_ticket_url values', async () => {
      for (const badUrl of [
        'http://example.com/tickets',
        'example.com/tickets',
        'javascript:alert(1)',
        'ftp://example.com/file',
        'https://',
        '   ',
      ]) {
        const errors = await invalidFields({
          ...validEvent,
          event_ticket_url: badUrl,
        });
        assert.ok(errors.includes('event_ticket_url'));
      }
    });

    it('rejects invalid IANA event_timezone values', async () => {
      for (const badTz of ['', 'Mars/Phobos', 'Europe/Zaporizhzhia', 'GMT+2']) {
        const errors = await invalidFields({
          ...validEvent,
          event_timezone: badTz,
        });
        assert.ok(errors.includes('event_timezone'));
      }
    });
  });
});
