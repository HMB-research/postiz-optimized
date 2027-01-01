'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import {
  FacebookDto,
  FACEBOOK_PRESETS,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto';
import { getPresetBackground } from '@gitroom/frontend/components/new-launch/providers/facebook/facebook.background';
import { Input } from '@gitroom/react/form/input';
import { Select } from '@gitroom/react/form/select';
import { Checkbox } from '@gitroom/react/form/checkbox';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { FacebookPreview } from '@gitroom/frontend/components/new-launch/providers/facebook/facebook.preview';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useEffect, useMemo } from 'react';
import {
  AutoLinkPreviewNote,
  useAutoLinkPreviewUrl,
} from '@gitroom/frontend/components/new-launch/providers/link.preview.card';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import timezones from 'timezones-list';
import {
  browserTimezone,
  isTimezone,
} from '@gitroom/frontend/components/layout/set.timezone';

const basePostTypes = [
  {
    value: 'post',
    label: 'Post',
  },
  {
    value: 'story',
    label: 'Story',
  },
];

// timezones-list includes names rejected by Intl/class-validator (e.g. Europe/Zaporizhzhia)
const baseTimezoneOptions = timezones
  .filter((zone) => isTimezone(zone.tzCode))
  .map((zone) => ({ value: zone.tzCode, label: zone.label }));

const EVENT_COVER_IMAGE_EXT = /\.(jpe?g|png)(\?|#|$)/i;

const getDefaultEventTimezone = () => {
  const tz = browserTimezone();
  return tz && isTimezone(tz) ? tz : 'UTC';
};

export const FacebookSettings = () => {
  const t = useT();
  const { facebookEventsEnabled } = useVariables();
  const { register, watch, setValue, trigger } = useSettings();
  const { value } = useIntegration();
  const postCurrentType = watch('post_type');
  const preset = watch('text_format_preset_id');
  const eventStart = watch('event_start');
  const eventEnd = watch('event_end');
  const eventTimezone = watch('event_timezone');

  const isStory = postCurrentType === 'story';
  const isEvent = postCurrentType === 'event';
  const isPost = !isStory && !isEvent;

  const autoLink = useAutoLinkPreviewUrl(isPost);

  const postTypes = useMemo(
    () =>
      facebookEventsEnabled || isEvent
        ? [...basePostTypes, { value: 'event', label: 'Event' }]
        : basePostTypes,
    [facebookEventsEnabled, isEvent]
  );

  const defaultTimezone = useMemo(() => getDefaultEventTimezone(), []);

  const timezoneOptions = useMemo(() => {
    const options = [...baseTimezoneOptions];
    const ensureOption = (tz?: string) => {
      if (tz && isTimezone(tz) && !options.some((item) => item.value === tz)) {
        options.unshift({ value: tz, label: tz });
      }
    };
    ensureOption('UTC');
    ensureOption(defaultTimezone);
    ensureOption(eventTimezone);
    return options;
  }, [defaultTimezone, eventTimezone]);

  // Facebook background presets only render on text-only Page posts (no media).
  const attachments = value?.[0]?.image || [];
  const hasMedia = !!value?.some((p) => !!p.image?.length);
  const presetAvailable = isPost && !hasMedia;
  const selectedBg = getPresetBackground(preset);
  const hasTooManyEventCovers = isEvent && attachments.length > 1;
  const hasInvalidEventCover =
    isEvent &&
    attachments.length === 1 &&
    !EVENT_COVER_IMAGE_EXT.test(attachments[0]?.path || '');

  // Clear any selected background when it can no longer apply (story / event / media),
  // so a stray combination never reaches the provider.
  useEffect(() => {
    if (!presetAvailable && preset) {
      setValue('text_format_preset_id', '');
    }
  }, [presetAvailable, preset, setValue]);

  useEffect(() => {
    if (isEvent && facebookEventsEnabled && !eventTimezone) {
      setValue('event_timezone', defaultTimezone, { shouldValidate: true });
    }
  }, [
    isEvent,
    facebookEventsEnabled,
    eventTimezone,
    defaultTimezone,
    setValue,
  ]);

  useEffect(() => {
    if (isEvent && facebookEventsEnabled && eventStart && eventEnd) {
      void trigger('event_end');
    }
  }, [isEvent, facebookEventsEnabled, eventStart, eventEnd, trigger]);

  return (
    <>
      <div className="pt-[20px]">
        <Select
          label="Post Type"
          {...register('post_type', {
            value: 'post',
          })}
        >
          <option value="">
            {t('select_post_type', 'Select Post Type...')}
          </option>
          {postTypes.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </Select>
      </div>

      {isEvent && facebookEventsEnabled && (
        <div className="flex flex-col gap-[10px] mt-[10px] p-[15px] border border-newTableBorder rounded-[8px]">
          <div className="text-[14px] font-medium mb-[5px]">
            {t('facebook_event_details', 'Event Details')}
          </div>
          <Input
            label={t('facebook_event_name', 'Event Name')}
            placeholder={t('facebook_event_name_placeholder', 'Event name')}
            {...register('event_name')}
          />
          <div className="flex flex-col gap-[10px]">
            <Input
              label={t('facebook_event_start', 'Start Date & Time')}
              type="datetime-local"
              {...register('event_start')}
            />
            <Input
              label={t('facebook_event_end', 'End Date & Time')}
              type="datetime-local"
              {...register('event_end')}
            />
          </div>
          <Select
            label={t('facebook_event_timezone', 'Timezone')}
            {...register('event_timezone')}
          >
            {timezoneOptions.map((zone) => (
              <option key={zone.value} value={zone.value}>
                {zone.label}
              </option>
            ))}
          </Select>
          <Input
            label={t('facebook_event_location', 'Location (in-person)')}
            placeholder={t(
              'facebook_event_location_placeholder',
              'Venue name or address'
            )}
            {...register('event_location')}
          />
          <Input
            label={t(
              'facebook_event_ticket_url',
              'Ticket URL (optional, HTTPS)'
            )}
            type="url"
            placeholder="https://example.com/tickets"
            {...register('event_ticket_url')}
          />
          <div className="text-[12px] opacity-70">
            {t(
              'facebook_event_media_note',
              'The post message is used as the event description. Attach at most one JPEG or PNG image as the event cover.'
            )}
          </div>
          {hasTooManyEventCovers && (
            <div className="text-red-400 text-[12px]">
              {t(
                'facebook_event_single_cover_warning',
                'Facebook events support only one cover image (JPEG or PNG).'
              )}
            </div>
          )}
          {hasInvalidEventCover && (
            <div className="text-red-400 text-[12px]">
              {t(
                'facebook_event_cover_format_warning',
                'The event cover image must be a JPEG or PNG file.'
              )}
            </div>
          )}
        </div>
      )}

      {isEvent && !facebookEventsEnabled && (
        <div className="text-[12px] opacity-70 mt-[8px]">
          {t(
            'facebook_events_disabled',
            'Facebook events are currently disabled.'
          )}
        </div>
      )}

      {isPost && (
        <>
          <Input
            label={t(
              'link_preview_url',
              'Link preview URL (only for posts without media)'
            )}
            {...register('url')}
          />
          {autoLink && <AutoLinkPreviewNote />}
          <Input
            label={'Video Title (only for video Post)'}
            {...register('title')}
          />
        </>
      )}

      {!isEvent && (
        <div className="mb-[18px]">
          <Checkbox
            label={t('label_made_with_ai', 'Made with AI')}
            {...register('made_with_ai')}
          />
        </div>
      )}

      {presetAvailable && (
        <>
          <Select
            label="Background (applies to text-only posts shorter than 130 characters, without a link preview URL)"
            hideErrors
            {...register('text_format_preset_id')}
            style={
              selectedBg
                ? { background: selectedBg.background, color: selectedBg.text }
                : undefined
            }
          >
            <option value="" style={{ background: '#ffffff', color: '#1c1e21' }}>
              {t('facebook_background_none', 'None (plain text)')}
            </option>
            {FACEBOOK_PRESETS.map((item) => {
              const bg = getPresetBackground(item.id);
              return (
                <option
                  key={item.id}
                  value={item.id}
                  style={
                    bg ? { background: bg.background, color: bg.text } : undefined
                  }
                >
                  {item.name}
                </option>
              );
            })}
          </Select>
          <div className="text-[12px] opacity-70 mt-[8px]">
            {t(
              'facebook_background_note',
              'Unofficial list: the colors shown are approximate, an unsupported background is dropped (published as plain text)'
            )}
          </div>
        </>
      )}
    </>
  );
};

export default withProvider<FacebookDto>({
  postComment: PostComment.COMMENT,
  minimumCharacters: [],
  SettingsComponent: FacebookSettings,
  CustomPreviewComponent: FacebookPreview,
  dto: FacebookDto,
  maximumCharacters: 63206,
});
