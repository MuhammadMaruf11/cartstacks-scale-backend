import { registerDecorator, ValidationOptions } from 'class-validator';
import { checkVideoUrl } from '../utils/youtube.util';

/**
 * PHASE 02: a product video link must be an http(s) URL without credentials, and a link on a YouTube host must name a
 * single valid video (11-character id). Blank values are handled by the caller (`""` clears the saved video).
 */
export function IsVideoUrl(options?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isVideoUrl',
      target: object.constructor,
      propertyName,
      options,
      validator: {
        validate: (value: unknown) => checkVideoUrl(value).ok,
        defaultMessage: (args) => {
          const r = checkVideoUrl(args?.value);
          return r.ok ? 'Invalid video link' : r.reason;
        },
      },
    });
  };
}
