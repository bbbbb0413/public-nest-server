import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RenameSessionInDto } from './rename-session-in.dto';

describe('RenameSessionInDto', () => {
  it('유효한 세션 제목이면 검증을 통과한다', async () => {
    const dto = plainToInstance(RenameSessionInDto, { title: '새로운 세션 제목' });
    const errors = await validate(dto);

    expect(errors.length).toBe(0);
  });

  it('100자의 세션 제목은 허용된다', async () => {
    const dto = plainToInstance(RenameSessionInDto, { title: 'a'.repeat(100) });
    const errors = await validate(dto);

    expect(errors.length).toBe(0);
  });

  it('title이 빈 문자열이면 유효성 검증에 실패한다', async () => {
    const dto = plainToInstance(RenameSessionInDto, { title: '' });
    const errors = await validate(dto);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('title');
    expect(errors[0].constraints).toHaveProperty('isNotEmpty');
  });

  it('title이 누락되었거나 undefined이면 유효성 검증에 실패한다', async () => {
    const dto = plainToInstance(RenameSessionInDto, {});
    const errors = await validate(dto);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('title');
  });

  it('title이 100자를 초과하면 유효성 검증에 실패한다', async () => {
    const dto = plainToInstance(RenameSessionInDto, { title: 'a'.repeat(101) });
    const errors = await validate(dto);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('title');
    expect(errors[0].constraints).toHaveProperty('maxLength');
  });

  it('title이 문자열이 아니면 유효성 검증에 실패한다', async () => {
    const dto = plainToInstance(RenameSessionInDto, { title: 12345 });
    const errors = await validate(dto);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('title');
    expect(errors[0].constraints).toHaveProperty('isString');
  });
});
