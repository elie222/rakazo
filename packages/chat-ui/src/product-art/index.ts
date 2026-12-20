import arch from "./arch.webp";
import bags from "./bags.webp";
import balcony from "./balcony.webp";
import dusk from "./dusk.webp";

const hotels = [arch, dusk, balcony];

export function productIllustration(isHotel: boolean | undefined, index: number) {
  return isHotel ? hotels[index % hotels.length] : bags;
}
