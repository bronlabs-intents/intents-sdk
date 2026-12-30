import { ethers } from 'ethers';

export function hashWithoutMetadata(code) {
  const size = ethers.dataLength(code);
  const metadataSize = Number(ethers.dataSlice(code, size - 2)) + 2;

  return ethers.keccak256(ethers.dataSlice(code, 0, size - metadataSize));
}
