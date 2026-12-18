import { registerDecorator, ValidationOptions } from 'class-validator';
import { checkWholePrice } from '../utils/integer-price.util';

/** MINI PHASE 07: the property must be a whole, non-negative, finite number. Decimals are rejected, never rounded. */
export function IsWholePrice(options?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isWholePrice',
      target: object.constructor,
      propertyName,
      options,
      validator: {
        validate: (value: unknown) => checkWholePrice(value).ok,
        defaultMessage: (args) => {
          const r = checkWholePrice(args?.value);
          return `${args?.property} ${r.ok ? 'is invalid' : r.reason}`;
        },
      },
    });
  };
}
