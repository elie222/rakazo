import { t } from "@lingui/core/macro";
import type { CollectionFieldType } from "@rakazo/contracts";

/** A CRM field type's name, the same in the web and mobile field editors. */
export function collectionFieldTypeLabel(type: CollectionFieldType): string {
  switch (type) {
    case "text":
      return t`Text`;
    case "number":
      return t`Number`;
    case "select":
      return t`Choice`;
    case "multi_select":
      return t`Multiple choices`;
    case "boolean":
      return t`Checkbox`;
    case "date":
      return t`Date`;
    case "url":
      return t`Link`;
    case "email":
      return t`Email`;
    case "phone":
      return t`Phone`;
    case "relation":
      return t`Link to list`;
  }
}
