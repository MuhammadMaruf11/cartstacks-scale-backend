import { Equals, IsEmail, IsNotEmpty } from 'class-validator';

export class CreateSubscriberDto {
  @IsEmail()
  @IsNotEmpty()
  email!: string;

  // Explicit opt-in: the sign-up form sends this only when the visitor submits next to the visible consent wording.
  // Without it nothing is stored (the server never assumes consent).
  @Equals(true, { message: 'You must agree to receive marketing emails to subscribe' })
  consent!: boolean;
}
