import React from 'react';
import { Button, ButtonProps, Text } from 'react-email';

const BUTTON_CLASS_NAME =
  'border bg-frameleaf-primary rounded-full no-underline hover:no-underline text-white hover:text-gray-50 font-bold uppercase';

export const FrameleafButton = ({ children, ...buttonProps }: ButtonProps) => (
  <Button {...buttonProps} className={BUTTON_CLASS_NAME}>
    <Text className="my-3 mx-8">{children}</Text>
  </Button>
);
