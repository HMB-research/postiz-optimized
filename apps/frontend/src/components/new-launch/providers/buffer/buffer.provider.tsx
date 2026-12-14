'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { Input } from '@gitroom/react/form/input';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { BufferDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/buffer.dto';

// Stored at connect on a Buffer channel that publishes to X
const publishesToX = (settings: any[]) =>
  !!settings?.find?.((p: any) => p?.title === 'Publishes to X')?.value;

const BufferSettings = () => {
  const t = useT();
  const { register } = useSettings();

  return (
    <>
      <Input
        label={t('label_quote_post_url', 'Quote post URL')}
        placeholder="https://x.com/handle/status/1234567890"
        {...register('quote_post_url')}
      />
      <div className="text-[12px] opacity-70">
        {t(
          'buffer_quote_post_url_note',
          'Only on a Buffer channel that publishes to X, on a post without comments or media',
        )}
      </div>
    </>
  );
};

export default withProvider({
  comments: (settings) => publishesToX(settings),
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: BufferSettings,
  CustomPreviewComponent: undefined,
  dto: BufferDto,
  maximumCharacters: 280,
});
