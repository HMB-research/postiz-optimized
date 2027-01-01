import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FacebookDto } from './facebook.dto';

const validateDto = async (input: Record<string, unknown>) => {
  const instance = plainToInstance(FacebookDto, input);
  return validate(instance);
};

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
      expect(await validateDto({})).toHaveLength(0);
    });

    it('allows regular post without event fields', async () => {
      expect(
        await validateDto({
          post_type: 'post',
          url: 'https://example.com',
          title: 'Launch video',
          made_with_ai: false,
        })
      ).toHaveLength(0);
    });

    it('allows story without event fields', async () => {
      expect(
        await validateDto({
          post_type: 'story',
          made_with_ai: true,
        })
      ).toHaveLength(0);
    });

    it('ignores invalid event fields when post_type is not event', async () => {
      expect(
        await validateDto({
          post_type: 'post',
          event_name: '',
          event_start: 'not-a-date',
          event_end: '2027-02-29T10:00',
          event_location: '   ',
          event_ticket_url: 'http://insecure.example.com',
          event_timezone: 'Mars/Olympus',
        })
      ).toHaveLength(0);
    });

    it('rejects unknown post_type values', async () => {
      const errors = await validateDto({ post_type: 'reel' });
      expect(errors.map((e) => e.property)).toContain('post_type');
    });
  });

  describe('event post_type', () => {
    it('accepts a valid in-person event without ticket URL', async () => {
      expect(await validateDto(validEvent)).toHaveLength(0);
    });

    it('accepts an empty string ticket URL', async () => {
      expect(
        await validateDto({ ...validEvent, event_ticket_url: '' })
      ).toHaveLength(0);
    });

    it('accepts a valid HTTPS ticket URL', async () => {
      expect(
        await validateDto({
          ...validEvent,
          event_ticket_url: 'https://tickets.example.com/events/42?ref=fb',
        })
      ).toHaveLength(0);
    });

    it('accepts a real leap-year date', async () => {
      expect(
        await validateDto({
          ...validEvent,
          event_start: '2028-02-29T09:00',
          event_end: '2028-02-29T10:30',
        })
      ).toHaveLength(0);
    });

    it('accepts UTC as event_timezone', async () => {
      expect(
        await validateDto({ ...validEvent, event_timezone: 'UTC' })
      ).toHaveLength(0);
    });

    it('requires event_name, event_start, event_end, event_location, and event_timezone', async () => {
      const errors = await validateDto({ post_type: 'event' });
      const properties = errors.map((e) => e.property);
      expect(properties).toEqual(
        expect.arrayContaining([
          'event_name',
          'event_start',
          'event_end',
          'event_location',
          'event_timezone',
        ])
      );
      expect(properties).not.toContain('event_ticket_url');
    });

    it('rejects whitespace-only event_name and event_location', async () => {
      const errors = await validateDto({
        ...validEvent,
        event_name: '   ',
        event_location: '\t\n',
      });
      const properties = errors.map((e) => e.property);
      expect(properties).toContain('event_name');
      expect(properties).toContain('event_location');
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
        const startErrors = await validateDto({
          ...validEvent,
          event_start: bad,
        });
        expect(startErrors.map((e) => e.property)).toContain('event_start');

        const endErrors = await validateDto({
          ...validEvent,
          event_end: bad,
        });
        expect(endErrors.map((e) => e.property)).toContain('event_end');
      }
    });

    it('rejects event_end equal to or before event_start', async () => {
      const equalErrors = await validateDto({
        ...validEvent,
        event_start: '2027-06-15T18:00',
        event_end: '2027-06-15T18:00',
      });
      expect(equalErrors.map((e) => e.property)).toContain('event_end');

      const earlierErrors = await validateDto({
        ...validEvent,
        event_start: '2027-06-15T18:00',
        event_end: '2027-06-15T17:59',
      });
      expect(earlierErrors.map((e) => e.property)).toContain('event_end');
    });

    it('does not add an end-after-start error when event_start is invalid', async () => {
      const errors = await validateDto({
        ...validEvent,
        event_start: '2027-02-29T10:00',
        event_end: '2027-02-28T10:00',
      });
      expect(errors.map((e) => e.property)).toEqual(['event_start']);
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
        const errors = await validateDto({
          ...validEvent,
          event_ticket_url: badUrl,
        });
        expect(errors.map((e) => e.property)).toContain('event_ticket_url');
      }
    });

    it('rejects invalid IANA event_timezone values', async () => {
      for (const badTz of ['', 'Mars/Phobos', 'Europe/Zaporizhzhia', 'GMT+2']) {
        const errors = await validateDto({
          ...validEvent,
          event_timezone: badTz,
        });
        expect(errors.map((e) => e.property)).toContain('event_timezone');
      }
    });
  });
});
