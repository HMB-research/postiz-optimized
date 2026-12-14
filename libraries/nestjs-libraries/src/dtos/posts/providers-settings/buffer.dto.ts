import { IsOptional, Matches } from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export const QUOTE_INVALID_URL =
  'Invalid quote post URL. It should be the address of an X post, like https://x.com/handle/status/1234567890';

export class BufferDto {
  @IsOptional()
  @Matches(
    /^(https:\/\/(www\.|mobile\.)?(x|twitter)\.com\/(\w{1,15}|i\/web)\/status\/\d{1,20}([/?#]\S*)?)?$/,
    {
      message: QUOTE_INVALID_URL,
    },
  )
  @JSONSchema({
    description:
      'Optional: the address of an X post to quote (https://x.com/<handle>/status/<id>). Only for a Buffer channel that publishes to X, on a post without comments or media.',
  })
  quote_post_url?: string;
}
